//! SCIM 2.0 provisioning (RFC 7643/7644, TD-015): the identity provider
//! creates, updates and deactivates members and pushes its groups.
//!
//! What matters most is offboarding (threat T4): `active = false` and
//! `DELETE` run exactly what an administrator's deactivation runs
//! (`domain::offboard`): sessions end, device keys go into the KRL.
//!
//! Mapping:
//! - a SCIM User is a member; `userName` is the email (or `emails` carries
//!   it), the login is derived from its local part, the role is `member`.
//!   SCIM never changes a role and never takes the last active owner away.
//! - a member that existed before is found by `userName` and adopted on the
//!   provider's first write.
//! - `DELETE` deactivates and hides the member from SCIM (members are never
//!   erased: the audit log refers to them); a later `POST` with the same
//!   `userName` revives it.
//! - a SCIM Group is an IdP group: its `displayName` is what policies name
//!   in `subjects.idpGroups`.
//!
//! Tolerated provider quirks: Entra ID sends `"op": "Replace"` and
//! `"value": "False"`, probes with a filter for a user that does not exist
//! and removes group members with a `value` list; Okta sends path-less
//! `replace` with an object, and `members[value eq "…"]` paths.
//!
//! Everything is audited with source `server` and kind `scim.*`.

use axum::body::Bytes;
use axum::extract::{FromRequestParts, Path, RawQuery, State};
use axum::http::request::Parts;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use jafari_team_proto::Role;
use jafari_team_proto::phase2::routes as p;
use serde_json::{Map, Value, json};

use super::bearer;
use crate::audit::{self, AuditDraft};
use crate::domain::{self, new_id};
use crate::error::ApiErr;
use crate::model::{MemberExt, MemberRow};
use crate::records::{self, KIND_SCIM_GROUP, ScimGroupRow};
use crate::siem::rfc3339;
use crate::store::{StoreError, Tx};
use crate::{AppState, crypto, policy};

const SCHEMA_USER: &str = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCHEMA_GROUP: &str = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCHEMA_LIST: &str = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const SCHEMA_ERROR: &str = "urn:ietf:params:scim:api:messages:2.0:Error";
const SCHEMA_PATCH: &str = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const SCHEMA_SPC: &str = "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig";
const SCHEMA_SCHEMA: &str = "urn:ietf:params:scim:schemas:core:2.0:Schema";
const SCHEMA_RESOURCE_TYPE: &str = "urn:ietf:params:scim:schemas:core:2.0:ResourceType";
const CONTENT_TYPE: &str = "application/scim+json";
const DEFAULT_PAGE: usize = 100;
const MAX_PAGE: usize = 200;
const MAX_GROUP_MEMBERS: usize = 5000;
const MAX_GROUPS: usize = 2000;
/// `last_used_at` of the token is refreshed at most this often.
const TOUCH_EVERY_SECS: i64 = 60;

// ───────────────────────── errors and answers ─────────────────────────

#[derive(Debug)]
pub struct ScimErr {
    status: StatusCode,
    scim_type: Option<&'static str>,
    detail: String,
}

type ScimResult<T> = Result<T, ScimErr>;

impl ScimErr {
    fn new(status: StatusCode, scim_type: Option<&'static str>, detail: impl Into<String>) -> Self {
        Self {
            status,
            scim_type,
            detail: detail.into(),
        }
    }
    fn invalid(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, Some("invalidValue"), detail)
    }
    fn syntax(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, Some("invalidSyntax"), detail)
    }
    fn not_found(what: &str) -> Self {
        Self::new(StatusCode::NOT_FOUND, None, format!("{what} not found"))
    }
    fn uniqueness(detail: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, Some("uniqueness"), detail)
    }
    fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            None,
            "a valid SCIM bearer token is required",
        )
    }
}

impl IntoResponse for ScimErr {
    fn into_response(self) -> Response {
        let mut body = json!({
            "schemas": [SCHEMA_ERROR],
            "status": self.status.as_u16().to_string(),
            "detail": self.detail,
        });
        if let Some(t) = self.scim_type {
            body["scimType"] = json!(t);
        }
        let mut response = answer(self.status, &body);
        if self.status == StatusCode::UNAUTHORIZED {
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                HeaderValue::from_static("Bearer realm=\"scim\""),
            );
        }
        response
    }
}

impl From<StoreError> for ScimErr {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::Conflict(_) => Self::uniqueness("the resource already exists"),
            other => {
                tracing::error!(error = %other, "SCIM: store error");
                Self::new(StatusCode::INTERNAL_SERVER_ERROR, None, "internal error")
            }
        }
    }
}

impl From<ApiErr> for ScimErr {
    fn from(e: ApiErr) -> Self {
        if e.status.is_server_error() {
            // Logged where it was built; nothing internal goes to the peer.
            let _ = e.into_response();
            return Self::new(StatusCode::INTERNAL_SERVER_ERROR, None, "internal error");
        }
        Self::new(e.status, None, e.message)
    }
}

fn answer(status: StatusCode, body: &Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, HeaderValue::from_static(CONTENT_TYPE))],
        body.to_string(),
    )
        .into_response()
}

fn ok(body: &Value) -> Response {
    answer(StatusCode::OK, body)
}

fn parse(body: &Bytes) -> ScimResult<Map<String, Value>> {
    match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(ScimErr::syntax("the body must be a JSON object")),
    }
}

// ───────────────────────── authentication ─────────────────────────

/// The identity provider, by the space's SCIM bearer token.
#[derive(Debug)]
pub struct ScimAuth;

impl FromRequestParts<AppState> for ScimAuth {
    type Rejection = ScimErr;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ScimResult<Self> {
        let token = bearer(&parts.headers).ok_or_else(ScimErr::unauthorized)?;
        let hash = crypto::token_hash(token);
        let now = state.now();
        let mut tx = state.store.begin().await?;
        let config = tx
            .space()
            .await?
            .and_then(|s| s.ext.scim)
            .filter(|c| crypto::ct_eq(c.token_hash.as_bytes(), hash.as_bytes()))
            .ok_or_else(ScimErr::unauthorized)?;
        drop(tx);
        if config
            .last_used_at
            .is_none_or(|t| now - t >= TOUCH_EVERY_SECS)
        {
            let mut tx = state.store.begin().await?;
            if let Some(mut space) = tx.space_lock().await? {
                // Still the same token: it may have been rotated meanwhile.
                if let Some(c) = space.ext.scim.as_mut().filter(|c| c.token_hash == hash) {
                    c.last_used_at = Some(now);
                    tx.space_update(&space).await?;
                    tx.commit().await?;
                }
            }
        }
        Ok(Self)
    }
}

// ───────────────────────── discovery ─────────────────────────

fn location(state: &AppState, kind: &str, id: &str) -> String {
    format!("{}{}/{kind}/{id}", state.config.public_url, p::SCIM_BASE)
}

pub async fn service_provider_config(State(state): State<AppState>, _auth: ScimAuth) -> Response {
    ok(&json!({
        "schemas": [SCHEMA_SPC],
        "patch": {"supported": true},
        "bulk": {"supported": false, "maxOperations": 0, "maxPayloadSize": 0},
        "filter": {"supported": true, "maxResults": MAX_PAGE},
        "changePassword": {"supported": false},
        "sort": {"supported": false},
        "etag": {"supported": false},
        "authenticationSchemes": [{
            "type": "oauthbearertoken",
            "name": "OAuth Bearer Token",
            "description": "The SCIM token created by the owner of the space",
            "primary": true,
        }],
        "meta": {
            "resourceType": "ServiceProviderConfig",
            "location": format!("{}{}", state.config.public_url, p::SCIM_SERVICE_PROVIDER_CONFIG),
        },
    }))
}

fn attribute(name: &str, kind: &str, multi: bool, required: bool, mutability: &str) -> Value {
    json!({
        "name": name,
        "type": kind,
        "multiValued": multi,
        "required": required,
        "caseExact": false,
        "mutability": mutability,
        "returned": "default",
        "uniqueness": if name == "userName" { "server" } else { "none" },
    })
}

fn schema_list(state: &AppState) -> Vec<Value> {
    let meta =
        |id: &str| json!({"resourceType": "Schema", "location": location(state, "Schemas", id)});
    vec![
        json!({
            "schemas": [SCHEMA_SCHEMA],
            "id": SCHEMA_USER,
            "name": "User",
            "description": "A member of the space",
            "attributes": [
                attribute("userName", "string", false, true, "readWrite"),
                attribute("displayName", "string", false, false, "readWrite"),
                attribute("active", "boolean", false, false, "readWrite"),
                attribute("externalId", "string", false, false, "readWrite"),
                attribute("emails", "complex", true, false, "readWrite"),
                attribute("name", "complex", false, false, "readWrite"),
                attribute("groups", "complex", true, false, "readOnly"),
            ],
            "meta": meta(SCHEMA_USER),
        }),
        json!({
            "schemas": [SCHEMA_SCHEMA],
            "id": SCHEMA_GROUP,
            "name": "Group",
            "description": "An identity provider group, named by access policies",
            "attributes": [
                attribute("displayName", "string", false, true, "readWrite"),
                attribute("externalId", "string", false, false, "readWrite"),
                attribute("members", "complex", true, false, "readWrite"),
            ],
            "meta": meta(SCHEMA_GROUP),
        }),
    ]
}

fn resource_type_list(state: &AppState) -> Vec<Value> {
    [
        ("User", "/Users", SCHEMA_USER),
        ("Group", "/Groups", SCHEMA_GROUP),
    ]
    .into_iter()
    .map(|(name, endpoint, schema)| {
        json!({
            "schemas": [SCHEMA_RESOURCE_TYPE],
            "id": name,
            "name": name,
            "endpoint": endpoint,
            "schema": schema,
            "meta": {
                "resourceType": "ResourceType",
                "location": location(state, "ResourceTypes", name),
            },
        })
    })
    .collect()
}

fn list_response(resources: Vec<Value>, total: usize, start: usize) -> Value {
    json!({
        "schemas": [SCHEMA_LIST],
        "totalResults": total,
        "startIndex": start,
        "itemsPerPage": resources.len(),
        "Resources": resources,
    })
}

pub async fn schemas(State(state): State<AppState>, _auth: ScimAuth) -> Response {
    let all = schema_list(&state);
    let total = all.len();
    ok(&list_response(all, total, 1))
}

pub async fn schema(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
) -> ScimResult<Response> {
    schema_list(&state)
        .iter()
        .find(|s| s["id"] == id.as_str())
        .map(ok)
        .ok_or_else(|| ScimErr::not_found("schema"))
}

pub async fn resource_types(State(state): State<AppState>, _auth: ScimAuth) -> Response {
    let all = resource_type_list(&state);
    let total = all.len();
    ok(&list_response(all, total, 1))
}

pub async fn resource_type(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
) -> ScimResult<Response> {
    resource_type_list(&state)
        .iter()
        .find(|s| s["id"] == id.as_str())
        .map(ok)
        .ok_or_else(|| ScimErr::not_found("resource type"))
}

// ───────────────────────── queries ─────────────────────────

#[derive(Debug, Default)]
struct ListQuery {
    /// `(attribute, value)` of an `attribute eq "value"` filter.
    filter: Option<(String, String)>,
    start: usize,
    count: usize,
    without_members: bool,
}

/// `attribute eq "value"`: the one filter form provisioning uses.
fn parse_filter(raw: &str) -> ScimResult<(String, String)> {
    let bad = || {
        ScimErr::new(
            StatusCode::BAD_REQUEST,
            Some("invalidFilter"),
            "only filters of the form `attribute eq \"value\"` are supported",
        )
    };
    let raw = raw.trim();
    let (attr, rest) = raw.split_once(char::is_whitespace).ok_or_else(bad)?;
    let rest = rest.trim_start();
    let (op, value) = rest.split_once(char::is_whitespace).ok_or_else(bad)?;
    if !op.eq_ignore_ascii_case("eq") {
        return Err(bad());
    }
    let value = value.trim();
    let value = value
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .ok_or_else(bad)?;
    if attr.is_empty() || value.contains('"') && !value.contains("\\\"") {
        return Err(bad());
    }
    Ok((
        attr.to_ascii_lowercase(),
        value.replace("\\\"", "\"").replace("\\\\", "\\"),
    ))
}

fn list_query(raw: Option<&str>) -> ScimResult<ListQuery> {
    let mut q = ListQuery {
        start: 1,
        count: DEFAULT_PAGE,
        ..ListQuery::default()
    };
    for (key, value) in url::form_urlencoded::parse(raw.unwrap_or("").as_bytes()) {
        match key.as_ref() {
            "filter" if !value.trim().is_empty() => q.filter = Some(parse_filter(&value)?),
            // RFC 7644 §3.4.2.4: below 1 means 1; a negative count means 0.
            "startIndex" => q.start = value.parse::<i64>().unwrap_or(1).max(1) as usize,
            "count" => {
                q.count = (value.parse::<i64>().unwrap_or(DEFAULT_PAGE as i64).max(0) as usize)
                    .min(MAX_PAGE);
            }
            "excludedAttributes" => {
                q.without_members = value.split(',').any(|a| a.trim() == "members");
            }
            _ => {}
        }
    }
    Ok(q)
}

fn page(q: &ListQuery, all: Vec<Value>) -> Value {
    let total = all.len();
    let resources = all
        .into_iter()
        .skip(q.start - 1)
        .take(q.count)
        .collect::<Vec<_>>();
    list_response(resources, total, q.start)
}

// ───────────────────────── users ─────────────────────────

fn visible(m: &MemberRow) -> bool {
    !m.ext.scim_deleted
}

fn user_name(m: &MemberRow) -> &str {
    m.ext.scim_user_name.as_deref().unwrap_or(&m.email)
}

fn user_out(state: &AppState, m: &MemberRow, groups: &[ScimGroupRow]) -> Value {
    let mut out = json!({
        "schemas": [SCHEMA_USER],
        "id": m.id,
        "userName": user_name(m),
        "displayName": m.display_name,
        "name": {"formatted": m.display_name},
        "active": m.active,
        "emails": [{"value": m.email, "type": "work", "primary": true}],
        "groups": groups
            .iter()
            .filter(|g| g.members.contains(&m.id))
            .map(|g| json!({"value": g.id, "display": g.display_name}))
            .collect::<Vec<_>>(),
        "meta": {
            "resourceType": "User",
            "created": rfc3339(m.created_at),
            "lastModified": rfc3339(m.ext.scim_updated_at.unwrap_or(m.created_at)),
            "location": location(state, "Users", &m.id),
        },
    });
    if let Some(external) = &m.ext.scim_external_id {
        out["externalId"] = json!(external);
    }
    out
}

/// What a create, replace or patch may set on a member.
#[derive(Debug, Default)]
struct UserChange {
    user_name: Option<String>,
    email: Option<String>,
    display_name: Option<String>,
    external_id: Option<Option<String>>,
    active: Option<bool>,
}

/// Entra ID sends booleans as the strings `"True"` / `"False"`.
fn as_bool(v: &Value) -> ScimResult<bool> {
    match v {
        Value::Bool(b) => Ok(*b),
        Value::String(s) if s.eq_ignore_ascii_case("true") => Ok(true),
        Value::String(s) if s.eq_ignore_ascii_case("false") => Ok(false),
        _ => Err(ScimErr::invalid("`active` must be true or false")),
    }
}

fn as_text(v: &Value, what: &str, max: usize) -> ScimResult<String> {
    let s = v
        .as_str()
        .map(str::trim)
        .ok_or_else(|| ScimErr::invalid(format!("`{what}` must be a string")))?;
    if s.chars().count() > max || s.chars().any(char::is_control) {
        return Err(ScimErr::invalid(format!("`{what}` is not acceptable")));
    }
    Ok(s.to_owned())
}

/// The address of an `emails` value: the primary one, else the first.
fn email_of(emails: &Value) -> Option<String> {
    let list = emails.as_array()?;
    list.iter()
        .find(|e| {
            e.get("primary")
                .is_some_and(|p| as_bool(p).unwrap_or(false))
        })
        .or_else(|| list.first())
        .and_then(|e| e.get("value"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_owned())
}

/// Reads the attributes of a User object (a POST/PUT body, or the value of
/// a path-less PATCH operation). Unknown attributes are ignored: providers
/// send whatever their attribute mapping holds.
fn read_user_object(obj: &Map<String, Value>, change: &mut UserChange) -> ScimResult<()> {
    for (key, value) in obj {
        match key.to_ascii_lowercase().as_str() {
            "username" => change.user_name = Some(as_text(value, "userName", 254)?),
            "displayname" => change.display_name = Some(as_text(value, "displayName", 128)?),
            "externalid" => {
                change.external_id = Some(match value {
                    Value::Null => None,
                    v => Some(as_text(v, "externalId", 256)?),
                });
            }
            "active" => change.active = Some(as_bool(value)?),
            "emails" => {
                if let Some(e) = email_of(value) {
                    change.email = Some(e);
                }
            }
            "name" => {
                if change.display_name.is_none()
                    && let Some(n) = name_of(value)
                {
                    change.display_name = Some(n);
                }
            }
            // Okta flattens paths into keys of the value object.
            "name.formatted" => change.display_name = Some(as_text(value, "name", 128)?),
            _ => {}
        }
    }
    Ok(())
}

fn name_of(name: &Value) -> Option<String> {
    let text = |k: &str| name.get(k).and_then(Value::as_str).map(str::trim);
    if let Some(f) = text("formatted").filter(|f| !f.is_empty()) {
        return Some(f.chars().take(128).collect());
    }
    let joined = [text("givenName"), text("familyName")]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    (!joined.is_empty()).then(|| joined.chars().take(128).collect())
}

/// One PATCH operation with a path on a User.
fn read_user_path(
    op: &str,
    path: &str,
    value: Option<&Value>,
    change: &mut UserChange,
) -> ScimResult<()> {
    let lower = path.to_ascii_lowercase();
    // `urn:…:User:active` → `active`
    let lower = lower
        .strip_prefix(&format!("{}:", SCHEMA_USER.to_ascii_lowercase()))
        .unwrap_or(&lower);
    if op == "remove" {
        match lower {
            "externalid" => change.external_id = Some(None),
            "active" | "username" => {
                return Err(ScimErr::new(
                    StatusCode::BAD_REQUEST,
                    Some("mutability"),
                    format!("`{path}` cannot be removed"),
                ));
            }
            _ => {}
        }
        return Ok(());
    }
    let value = value.ok_or_else(|| ScimErr::invalid("the operation has no value"))?;
    match lower {
        "active" => change.active = Some(as_bool(value)?),
        "username" => change.user_name = Some(as_text(value, "userName", 254)?),
        "displayname" | "name.formatted" => {
            change.display_name = Some(as_text(value, "displayName", 128)?);
        }
        "externalid" => change.external_id = Some(Some(as_text(value, "externalId", 256)?)),
        "emails" => {
            if let Some(e) = email_of(value) {
                change.email = Some(e);
            }
        }
        "name" => {
            if let Some(n) = name_of(value) {
                change.display_name = Some(n);
            }
        }
        // `emails[type eq "work"].value`, `emails[primary eq true].value`
        p if p.starts_with("emails[") && p.ends_with("].value") => {
            change.email = Some(as_text(value, "emails.value", 254)?);
        }
        _ => {}
    }
    Ok(())
}

/// `(op, path, value)` of one PATCH operation; `op` is lower-cased.
type PatchOperation = (String, Option<String>, Option<Value>);

/// Parses a PatchOp body into its operations.
fn patch_operations(body: &Map<String, Value>) -> ScimResult<Vec<PatchOperation>> {
    let declared = body
        .get("schemas")
        .and_then(Value::as_array)
        .is_some_and(|s| s.iter().any(|x| x == SCHEMA_PATCH));
    if !declared {
        return Err(ScimErr::syntax("the body must be a SCIM PatchOp"));
    }
    let operations = body
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("operations"))
        .and_then(|(_, v)| v.as_array())
        .ok_or_else(|| ScimErr::syntax("the PatchOp has no Operations"))?;
    if operations.len() > 1000 {
        return Err(ScimErr::invalid("too many operations"));
    }
    operations
        .iter()
        .map(|o| {
            let op = o
                .get("op")
                .and_then(Value::as_str)
                .map(str::to_ascii_lowercase)
                .filter(|op| matches!(op.as_str(), "add" | "replace" | "remove"))
                .ok_or_else(|| ScimErr::syntax("`op` must be add, replace or remove"))?;
            let path = o
                .get("path")
                .and_then(Value::as_str)
                .map(|p| p.trim().to_owned())
                .filter(|p| !p.is_empty());
            Ok((op, path, o.get("value").cloned()))
        })
        .collect()
}

fn valid_email(email: &str) -> bool {
    email.len() <= 254
        && !email.contains(char::is_whitespace)
        && email.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty() && domain.contains('.') || {
                // `user@localhost`-style names of test directories
                !local.is_empty() && !domain.is_empty()
            }
        })
}

/// A login that is free, derived from the email's local part.
async fn free_login(tx: &mut dyn Tx, email: &str) -> ScimResult<String> {
    let mut base = policy::slug(email.split('@').next().unwrap_or(""));
    base.truncate(28);
    if base.is_empty() || !policy::valid_name(&base) {
        "member".clone_into(&mut base);
    }
    let mut login = base.clone();
    let mut n = 1;
    while tx.member_by_login(&login).await?.is_some() {
        n += 1;
        login = format!("{base}-{n}");
    }
    Ok(login)
}

async fn groups_all(tx: &mut dyn Tx) -> ScimResult<Vec<ScimGroupRow>> {
    Ok(records::list(tx, KIND_SCIM_GROUP).await?)
}

/// A member SCIM can see, under its row lock.
async fn member_locked(tx: &mut dyn Tx, id: &str) -> ScimResult<MemberRow> {
    tx.member_lock(id)
        .await?
        .filter(visible)
        .ok_or_else(|| ScimErr::not_found("user"))
}

async fn active_owners(tx: &mut dyn Tx) -> ScimResult<usize> {
    Ok(tx
        .members()
        .await?
        .iter()
        .filter(|m| m.active && m.role == Role::Owner)
        .count())
}

/// Applies a change to a member the provider manages from now on. The space
/// row is locked first whenever the change may deactivate (lock order).
async fn apply_user_change(
    state: &AppState,
    id: &str,
    change: UserChange,
    delete: bool,
) -> ScimResult<Option<Value>> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let mut space = domain::space_locked(tx.as_mut()).await?;
    let mut member = member_locked(tx.as_mut(), id).await?;
    let before = member.clone();

    if let Some(user_name) = &change.user_name {
        if user_name.is_empty() {
            return Err(ScimErr::invalid("`userName` must not be empty"));
        }
        member.ext.scim_user_name = Some(user_name.clone());
    }
    // The address: `emails` when given, else a `userName` that is one.
    let email = change
        .email
        .clone()
        .or_else(|| change.user_name.clone().filter(|u| u.contains('@')));
    if let Some(email) = email.filter(|e| !e.eq_ignore_ascii_case(&member.email)) {
        if !valid_email(&email) {
            return Err(ScimErr::invalid("the email is not an email address"));
        }
        if tx
            .member_by_email(&email)
            .await?
            .is_some_and(|other| other.id != member.id)
        {
            return Err(ScimErr::uniqueness("another member has this email"));
        }
        member.email = email;
    }
    if let Some(name) = change.display_name.filter(|n| !n.is_empty()) {
        member.display_name = name;
    }
    if let Some(external) = change.external_id {
        member.ext.scim_external_id = external;
    }
    member.ext.scim = true;
    member.ext.scim_updated_at = Some(now);

    let deactivate = member.active && (delete || change.active == Some(false));
    let activate = !member.active && !delete && change.active == Some(true);
    if deactivate {
        if member.role == Role::Owner && active_owners(tx.as_mut()).await? <= 1 {
            return Err(ScimErr::new(
                StatusCode::CONFLICT,
                None,
                "the space must keep at least one active owner",
            ));
        }
        // Offboarding (T4): the same as an administrator's deactivation.
        domain::offboard(tx.as_mut(), &mut space, &mut member, None, "scim", now).await?;
    }
    if activate {
        member.active = true;
    }
    if delete {
        member.ext.scim_deleted = true;
    }
    tx.member_update(&member).await?;

    let kind = if delete {
        "scim.user.delete"
    } else if deactivate {
        "scim.user.deactivate"
    } else if activate {
        "scim.user.activate"
    } else {
        "scim.user.update"
    };
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server(kind).member(&member).details(json!({
            "userName": user_name(&member),
            "externalId": member.ext.scim_external_id,
            "email": member.email,
            "previousEmail": (before.email != member.email).then_some(&before.email),
            "active": member.active,
            "adopted": !before.ext.scim,
        })),
    )
    .await?;

    let out = if delete {
        // Gone for the provider: out of its groups too.
        let touched = remove_from_groups(tx.as_mut(), &member.id, now).await?;
        if touched {
            sync_member_groups(tx.as_mut(), std::slice::from_ref(&member.id)).await?;
        }
        None
    } else {
        let groups = groups_all(tx.as_mut()).await?;
        Some(user_out(state, &member, &groups))
    };
    tx.commit().await?;
    Ok(out)
}

pub async fn users_list(
    State(state): State<AppState>,
    _auth: ScimAuth,
    RawQuery(raw): RawQuery,
) -> ScimResult<Response> {
    let q = list_query(raw.as_deref())?;
    let mut tx = state.store.begin().await?;
    let groups = groups_all(tx.as_mut()).await?;
    let mut members: Vec<MemberRow> = tx.members().await?.into_iter().filter(visible).collect();
    members.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
    if let Some((attr, value)) = &q.filter {
        let same = |s: &str| s.eq_ignore_ascii_case(value);
        members.retain(|m| match attr.as_str() {
            "username" => same(user_name(m)) || same(&m.email),
            "externalid" => m.ext.scim_external_id.as_deref() == Some(value.as_str()),
            "id" => m.id == *value,
            "emails.value" | "emails" => same(&m.email),
            // An attribute nobody has matches nobody.
            _ => false,
        });
    }
    let all = members
        .iter()
        .map(|m| user_out(&state, m, &groups))
        .collect();
    Ok(ok(&page(&q, all)))
}

pub async fn user_get(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
) -> ScimResult<Response> {
    let mut tx = state.store.begin().await?;
    let member = tx
        .member_get(&id)
        .await?
        .filter(visible)
        .ok_or_else(|| ScimErr::not_found("user"))?;
    let groups = groups_all(tx.as_mut()).await?;
    Ok(ok(&user_out(&state, &member, &groups)))
}

pub async fn user_create(
    State(state): State<AppState>,
    _auth: ScimAuth,
    body: Bytes,
) -> ScimResult<Response> {
    let body = parse(&body)?;
    let mut change = UserChange::default();
    read_user_object(&body, &mut change)?;
    let user_name_given = change
        .user_name
        .clone()
        .filter(|u| !u.is_empty())
        .ok_or_else(|| ScimErr::invalid("`userName` is required"))?;
    let email = change
        .email
        .clone()
        .or_else(|| Some(user_name_given.clone()).filter(|u| u.contains('@')))
        .filter(|e| valid_email(e))
        .ok_or_else(|| {
            ScimErr::invalid("`userName` must be an email address, or `emails` must carry one")
        })?;

    let now = state.now();
    let mut tx = state.store.begin().await?;
    let existing = match tx.member_by_email(&email).await? {
        Some(m) => Some(m),
        None => tx
            .members()
            .await?
            .into_iter()
            .find(|m| user_name(m).eq_ignore_ascii_case(&user_name_given)),
    };
    if let Some(existing) = existing {
        if visible(&existing) {
            return Err(ScimErr::uniqueness("a user with this userName exists"));
        }
        // Deleted through SCIM earlier: the same person comes back.
        drop(tx);
        let mut tx = state.store.begin().await?;
        let mut member = tx
            .member_lock(&existing.id)
            .await?
            .ok_or_else(|| ScimErr::not_found("user"))?;
        member.ext.scim_deleted = false;
        member.ext.scim = true;
        member.ext.scim_user_name = Some(user_name_given);
        member.ext.scim_external_id = change.external_id.flatten();
        member.ext.scim_updated_at = Some(now);
        member.active = change.active.unwrap_or(true);
        if let Some(name) = change.display_name.filter(|n| !n.is_empty()) {
            member.display_name = name;
        }
        tx.member_update(&member).await?;
        audit::append(
            tx.as_mut(),
            now,
            AuditDraft::server("scim.user.create")
                .member(&member)
                .details(json!({
                    "userName": user_name(&member),
                    "externalId": member.ext.scim_external_id,
                    "active": member.active,
                    "revived": true,
                })),
        )
        .await?;
        let groups = groups_all(tx.as_mut()).await?;
        let out = user_out(&state, &member, &groups);
        tx.commit().await?;
        return Ok(created(&out));
    }

    let login = free_login(tx.as_mut(), &email).await?;
    let member = MemberRow {
        id: new_id(),
        display_name: change
            .display_name
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| login.clone()),
        login,
        email,
        role: Role::Member,
        active: change.active.unwrap_or(true),
        idp_groups: Vec::new(),
        created_at: now,
        last_seen_at: None,
        password_hash: None,
        must_change_password: false,
        totp_secret_sealed: None,
        totp_confirmed: false,
        totp_last_step: 0,
        oidc_subject: None,
        ext: MemberExt {
            scim: true,
            scim_external_id: change.external_id.flatten(),
            scim_user_name: Some(user_name_given),
            scim_updated_at: Some(now),
            ..MemberExt::default()
        },
    };
    tx.member_insert(&member).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("scim.user.create")
            .member(&member)
            .details(json!({
                "userName": user_name(&member),
                "externalId": member.ext.scim_external_id,
                "email": member.email,
                "active": member.active,
                "role": "member",
            })),
    )
    .await?;
    let out = user_out(&state, &member, &[]);
    tx.commit().await?;
    Ok(created(&out))
}

fn created(body: &Value) -> Response {
    let mut response = answer(StatusCode::CREATED, body);
    if let Some(location) = body["meta"]["location"]
        .as_str()
        .and_then(|l| HeaderValue::from_str(l).ok())
    {
        response.headers_mut().insert(header::LOCATION, location);
    }
    response
}

pub async fn user_put(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
    body: Bytes,
) -> ScimResult<Response> {
    let body = parse(&body)?;
    let mut change = UserChange::default();
    read_user_object(&body, &mut change)?;
    if change.user_name.as_deref().is_none_or(str::is_empty) {
        return Err(ScimErr::invalid("`userName` is required"));
    }
    // A replace without `active` means the default: active.
    change.active.get_or_insert(true);
    let out = apply_user_change(&state, &id, change, false).await?;
    Ok(ok(&out.unwrap_or(Value::Null)))
}

pub async fn user_patch(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
    body: Bytes,
) -> ScimResult<Response> {
    let body = parse(&body)?;
    let mut change = UserChange::default();
    for (op, path, value) in patch_operations(&body)? {
        match (path, &value) {
            (Some(path), _) => read_user_path(&op, &path, value.as_ref(), &mut change)?,
            (None, Some(Value::Object(obj))) if op != "remove" => {
                read_user_object(obj, &mut change)?;
            }
            _ => {
                return Err(ScimErr::new(
                    StatusCode::BAD_REQUEST,
                    Some("noTarget"),
                    "an operation without a path needs an object value",
                ));
            }
        }
    }
    let out = apply_user_change(&state, &id, change, false).await?;
    Ok(ok(&out.unwrap_or(Value::Null)))
}

pub async fn user_delete(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
) -> ScimResult<StatusCode> {
    apply_user_change(&state, &id, UserChange::default(), true).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ───────────────────────── groups ─────────────────────────

fn group_out(
    state: &AppState,
    g: &ScimGroupRow,
    members: &[MemberRow],
    with_members: bool,
) -> Value {
    let mut out = json!({
        "schemas": [SCHEMA_GROUP],
        "id": g.id,
        "displayName": g.display_name,
        "meta": {
            "resourceType": "Group",
            "created": rfc3339(g.created_at),
            "lastModified": rfc3339(g.updated_at),
            "location": location(state, "Groups", &g.id),
        },
    });
    if with_members {
        out["members"] = g
            .members
            .iter()
            .map(|id| {
                let display = members
                    .iter()
                    .find(|m| &m.id == id)
                    .map(|m| user_name(m).to_owned());
                json!({"value": id, "display": display, "$ref": location(state, "Users", id)})
            })
            .collect();
    }
    if let Some(external) = &g.external_id {
        out["externalId"] = json!(external);
    }
    out
}

/// Member ids of a `members` value: `[{"value": "<id>"}, …]`.
fn member_ids(value: &Value) -> ScimResult<Vec<String>> {
    let list = match value {
        Value::Array(list) => list.as_slice(),
        Value::Null => &[],
        // A single member object.
        one @ Value::Object(_) => std::slice::from_ref(one),
        _ => return Err(ScimErr::invalid("`members` must be a list")),
    };
    list.iter()
        .map(|m| {
            m.get("value")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .ok_or_else(|| ScimErr::invalid("a member needs a `value`"))
        })
        .collect()
}

fn group_name(value: &Value) -> ScimResult<String> {
    let name = as_text(value, "displayName", 256)?;
    if name.is_empty() {
        return Err(ScimErr::invalid("`displayName` must not be empty"));
    }
    Ok(name)
}

/// Drops duplicates and insists that every member exists for SCIM.
async fn checked_members(tx: &mut dyn Tx, ids: Vec<String>) -> ScimResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if out.contains(&id) {
            continue;
        }
        if tx.member_get(&id).await?.filter(visible).is_none() {
            return Err(ScimErr::invalid(format!("member `{id}` does not exist")));
        }
        out.push(id);
    }
    if out.len() > MAX_GROUP_MEMBERS {
        return Err(ScimErr::invalid("too many members in one group"));
    }
    Ok(out)
}

/// Recomputes `idp_groups` of the given members from the SCIM groups. A
/// member that SCIM puts into a group is managed by the provider from then
/// on (its OIDC `groups` claim no longer replaces them).
async fn sync_member_groups(tx: &mut dyn Tx, ids: &[String]) -> ScimResult<()> {
    let groups = groups_all(tx).await?;
    for id in ids {
        let Some(mut member) = tx.member_lock(id).await? else {
            continue;
        };
        let mut names: Vec<String> = groups
            .iter()
            .filter(|g| g.members.contains(id))
            .map(|g| g.display_name.clone())
            .collect();
        names.sort();
        names.dedup();
        if member.idp_groups != names || !member.ext.scim {
            member.idp_groups = names;
            member.ext.scim = true;
            tx.member_update(&member).await?;
        }
    }
    Ok(())
}

async fn remove_from_groups(tx: &mut dyn Tx, member_id: &str, now: i64) -> ScimResult<bool> {
    let mut touched = false;
    for listed in groups_all(tx).await? {
        if !listed.members.iter().any(|m| m == member_id) {
            continue;
        }
        if let Some(mut g) = records::get::<ScimGroupRow>(tx, KIND_SCIM_GROUP, &listed.id).await? {
            g.members.retain(|m| m != member_id);
            g.updated_at = now;
            records::put(tx, KIND_SCIM_GROUP, &g.id, &g, g.created_at).await?;
            touched = true;
        }
    }
    Ok(touched)
}

fn group_details(g: &ScimGroupRow, before: Option<&ScimGroupRow>) -> Value {
    let added: Vec<&String> = g
        .members
        .iter()
        .filter(|m| before.is_none_or(|b| !b.members.contains(m)))
        .collect();
    let removed: Vec<&String> = before
        .map(|b| {
            b.members
                .iter()
                .filter(|m| !g.members.contains(m))
                .collect()
        })
        .unwrap_or_default();
    json!({
        "groupId": g.id,
        "displayName": g.display_name,
        "previousDisplayName": before
            .filter(|b| b.display_name != g.display_name)
            .map(|b| &b.display_name),
        "externalId": g.external_id,
        "members": g.members.len(),
        "added": added,
        "removed": removed,
    })
}

/// Saves a group, audits the change and brings its (old and new) members'
/// `idp_groups` in line.
async fn save_group(
    tx: &mut dyn Tx,
    g: &ScimGroupRow,
    before: Option<&ScimGroupRow>,
    kind: &str,
    now: i64,
) -> ScimResult<()> {
    if before.is_none_or(|b| b.display_name != g.display_name)
        && groups_all(tx)
            .await?
            .iter()
            .any(|other| other.id != g.id && other.display_name == g.display_name)
    {
        return Err(ScimErr::uniqueness("a group with this displayName exists"));
    }
    records::put(tx, KIND_SCIM_GROUP, &g.id, g, g.created_at).await?;
    audit::append(
        tx,
        now,
        AuditDraft::server(kind).details(group_details(g, before)),
    )
    .await?;
    let mut affected = g.members.clone();
    if let Some(b) = before {
        affected.extend(b.members.iter().filter(|m| !g.members.contains(m)).cloned());
    }
    sync_member_groups(tx, &affected).await
}

pub async fn groups_list(
    State(state): State<AppState>,
    _auth: ScimAuth,
    RawQuery(raw): RawQuery,
) -> ScimResult<Response> {
    let q = list_query(raw.as_deref())?;
    let mut tx = state.store.begin().await?;
    let mut groups = groups_all(tx.as_mut()).await?;
    groups.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
    if let Some((attr, value)) = &q.filter {
        groups.retain(|g| match attr.as_str() {
            "displayname" => g.display_name == *value,
            "externalid" => g.external_id.as_deref() == Some(value.as_str()),
            "id" => g.id == *value,
            _ => false,
        });
    }
    let members = tx.members().await?;
    let all = groups
        .iter()
        .map(|g| group_out(&state, g, &members, !q.without_members))
        .collect();
    Ok(ok(&page(&q, all)))
}

pub async fn group_get(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
    RawQuery(raw): RawQuery,
) -> ScimResult<Response> {
    let q = list_query(raw.as_deref())?;
    let mut tx = state.store.begin().await?;
    let group = groups_all(tx.as_mut())
        .await?
        .into_iter()
        .find(|g| g.id == id)
        .ok_or_else(|| ScimErr::not_found("group"))?;
    let members = tx.members().await?;
    Ok(ok(&group_out(&state, &group, &members, !q.without_members)))
}

pub async fn group_create(
    State(state): State<AppState>,
    _auth: ScimAuth,
    body: Bytes,
) -> ScimResult<Response> {
    let body = parse(&body)?;
    let display_name = group_name(body.get("displayName").unwrap_or(&Value::Null))?;
    let external_id = match body.get("externalId") {
        None | Some(Value::Null) => None,
        Some(v) => Some(as_text(v, "externalId", 256)?),
    };
    let now = state.now();
    let mut tx = state.store.begin().await?;
    // Serialises group changes (uniqueness of names) on the space row.
    domain::space_locked(tx.as_mut()).await?;
    if groups_all(tx.as_mut()).await?.len() >= MAX_GROUPS {
        return Err(ScimErr::invalid("too many groups"));
    }
    let members = checked_members(
        tx.as_mut(),
        member_ids(body.get("members").unwrap_or(&Value::Null))?,
    )
    .await?;
    let group = ScimGroupRow {
        id: new_id(),
        display_name,
        external_id,
        members,
        created_at: now,
        updated_at: now,
    };
    save_group(tx.as_mut(), &group, None, "scim.group.create", now).await?;
    let all = tx.members().await?;
    let out = group_out(&state, &group, &all, true);
    tx.commit().await?;
    Ok(created(&out))
}

async fn group_locked(tx: &mut dyn Tx, id: &str) -> ScimResult<ScimGroupRow> {
    domain::space_locked(tx).await?;
    records::get::<ScimGroupRow>(tx, KIND_SCIM_GROUP, id)
        .await?
        .ok_or_else(|| ScimErr::not_found("group"))
}

pub async fn group_put(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
    body: Bytes,
) -> ScimResult<Response> {
    let body = parse(&body)?;
    let display_name = group_name(body.get("displayName").unwrap_or(&Value::Null))?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let before = group_locked(tx.as_mut(), &id).await?;
    let mut group = before.clone();
    group.display_name = display_name;
    if let Some(v) = body.get("externalId") {
        group.external_id = match v {
            Value::Null => None,
            v => Some(as_text(v, "externalId", 256)?),
        };
    }
    group.members = checked_members(
        tx.as_mut(),
        member_ids(body.get("members").unwrap_or(&Value::Null))?,
    )
    .await?;
    group.updated_at = now;
    save_group(tx.as_mut(), &group, Some(&before), "scim.group.update", now).await?;
    let all = tx.members().await?;
    let out = group_out(&state, &group, &all, true);
    tx.commit().await?;
    Ok(ok(&out))
}

/// `members[value eq "<id>"]` → the id.
fn member_path_id(path: &str) -> Option<String> {
    let inner = path
        .strip_prefix("members[")
        .or_else(|| path.strip_prefix("Members["))?
        .strip_suffix(']')?;
    let (attr, value) = parse_filter(inner).ok()?;
    (attr == "value").then_some(value)
}

pub async fn group_patch(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
    body: Bytes,
) -> ScimResult<Response> {
    let body = parse(&body)?;
    let operations = patch_operations(&body)?;
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let before = group_locked(tx.as_mut(), &id).await?;
    let mut group = before.clone();
    for (op, path, value) in operations {
        let lower = path.as_deref().map(str::to_ascii_lowercase);
        match (op.as_str(), lower.as_deref(), value) {
            // ── members ──
            ("add", Some("members"), Some(v)) => {
                for m in member_ids(&v)? {
                    if !group.members.contains(&m) {
                        group.members.push(m);
                    }
                }
            }
            ("replace", Some("members"), Some(v)) => group.members = member_ids(&v)?,
            // Entra ID: the members to remove are listed in `value`.
            ("remove", Some("members"), Some(v)) if !v.is_null() => {
                let gone = member_ids(&v)?;
                group.members.retain(|m| !gone.contains(m));
            }
            ("remove", Some("members"), _) => group.members.clear(),
            ("remove", Some(p), _) if p.starts_with("members[") => {
                let gone = path.as_deref().and_then(member_path_id).ok_or_else(|| {
                    ScimErr::new(
                        StatusCode::BAD_REQUEST,
                        Some("invalidPath"),
                        "only `members[value eq \"<id>\"]` is supported",
                    )
                })?;
                group.members.retain(|m| *m != gone);
            }
            // ── attributes ──
            ("add" | "replace", Some("displayname"), Some(v)) => {
                group.display_name = group_name(&v)?;
            }
            ("add" | "replace", Some("externalid"), Some(v)) => {
                group.external_id = Some(as_text(&v, "externalId", 256)?);
            }
            ("remove", Some("externalid"), _) => group.external_id = None,
            // Okta: `{"op": "replace", "value": {"id": "…", "displayName": "…"}}`
            ("add" | "replace", None, Some(Value::Object(obj))) => {
                for (key, v) in &obj {
                    match key.to_ascii_lowercase().as_str() {
                        "displayname" => group.display_name = group_name(v)?,
                        "externalid" => {
                            group.external_id = Some(as_text(v, "externalId", 256)?);
                        }
                        "members" => {
                            let ids = member_ids(v)?;
                            if op == "replace" {
                                group.members = ids;
                            } else {
                                for m in ids {
                                    if !group.members.contains(&m) {
                                        group.members.push(m);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            (_, None, _) => {
                return Err(ScimErr::new(
                    StatusCode::BAD_REQUEST,
                    Some("noTarget"),
                    "an operation without a path needs an object value",
                ));
            }
            // Attributes this server does not keep.
            _ => {}
        }
    }
    // Members that were there stay acceptable (one may have been deleted
    // since); new ones must exist.
    let fresh: Vec<String> = group
        .members
        .iter()
        .filter(|m| !before.members.contains(m))
        .cloned()
        .collect();
    checked_members(tx.as_mut(), fresh).await?;
    if group.members.len() > MAX_GROUP_MEMBERS {
        return Err(ScimErr::invalid("too many members in one group"));
    }
    if group != before {
        group.updated_at = now;
        save_group(tx.as_mut(), &group, Some(&before), "scim.group.update", now).await?;
    }
    let all = tx.members().await?;
    let out = group_out(&state, &group, &all, true);
    tx.commit().await?;
    Ok(ok(&out))
}

pub async fn group_delete(
    State(state): State<AppState>,
    _auth: ScimAuth,
    Path(id): Path<String>,
) -> ScimResult<StatusCode> {
    let now = state.now();
    let mut tx = state.store.begin().await?;
    let group = group_locked(tx.as_mut(), &id).await?;
    tx.record_delete(KIND_SCIM_GROUP, &id).await?;
    audit::append(
        tx.as_mut(),
        now,
        AuditDraft::server("scim.group.delete").details(json!({
            "groupId": group.id,
            "displayName": group.display_name,
            "members": group.members.len(),
        })),
    )
    .await?;
    // Whatever the group granted through policies ends with it.
    sync_member_groups(tx.as_mut(), &group.members).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
