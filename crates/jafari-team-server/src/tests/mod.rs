//! In-process tests: the real router and handlers over the in-memory store
//! (and, when `JAFARI_TEAM_TEST_DATABASE_URL` is set, over PostgreSQL).

mod access;
mod agent_siem;
mod ca_leak;
mod canary;
mod client3;
mod control;
mod gateway;
mod handoff;
mod hardening;
mod listing;
mod login;
mod oidc;
mod pg;
mod phase3;
mod scim;
mod web;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, header};
use jafari_team_ca::ssh_key::PrivateKey;
use jafari_team_proto::server_ext::CSRF_HEADER;
use jafari_team_proto::{
    CertNonce, CertificateRequest, Device, Environment, OsUser, Policy, PolicyInput,
    PolicySubjects, RegisterDeviceRequest, Role, Session, TeamServer, TeamServerInput, routes,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tower::ServiceExt;

use crate::config::Config;
use crate::domain::{self, new_id};
use crate::model::MemberRow;
use crate::setup::{InitParams, init_space};
use crate::store::Store;
use crate::store::mem::MemStore;
use crate::{AppState, http};

pub const SECRET: &str = "test-secret-0123456789abcdef0123456789";
pub const OWNER_EMAIL: &str = "owner@acme.test";
pub const OWNER_INITIAL_PASSWORD: &str = "initial-password";
pub const OWNER_PASSWORD: &str = "a much better password";

pub struct App {
    pub state: AppState,
    pub router: Router,
    pub owner_id: String,
}

#[derive(Default)]
pub struct Call {
    method: Option<Method>,
    path: String,
    bearer: Option<String>,
    cookies: Vec<String>,
    csrf: Option<String>,
    body: Option<Value>,
    raw_body: Option<(String, Vec<u8>)>,
    extra: Vec<(String, String)>,
}

pub fn get(path: &str) -> Call {
    Call {
        method: Some(Method::GET),
        path: path.to_owned(),
        ..Default::default()
    }
}

pub fn post<B: serde::Serialize>(path: &str, body: &B) -> Call {
    send(Method::POST, path, body)
}

pub fn send<B: serde::Serialize>(method: Method, path: &str, body: &B) -> Call {
    Call {
        method: Some(method),
        path: path.to_owned(),
        body: Some(serde_json::to_value(body).unwrap()),
        ..Default::default()
    }
}

pub fn delete(path: &str) -> Call {
    Call {
        method: Some(Method::DELETE),
        path: path.to_owned(),
        ..Default::default()
    }
}

impl Call {
    pub fn bearer(mut self, token: &str) -> Self {
        self.bearer = Some(token.to_owned());
        self
    }
    pub fn cookie(mut self, name: &str, value: &str) -> Self {
        self.cookies.push(format!("{name}={value}"));
        self
    }
    pub fn csrf(mut self, token: &str) -> Self {
        self.csrf = Some(token.to_owned());
        self
    }
    pub fn raw(mut self, content_type: &str, body: &[u8]) -> Self {
        self.raw_body = Some((content_type.to_owned(), body.to_vec()));
        self.body = None;
        self
    }
}

pub struct Reply {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn json<T: DeserializeOwned>(&self) -> T {
        serde_json::from_slice(&self.body).unwrap_or_else(|e| {
            panic!(
                "{e}: status {} body {}",
                self.status,
                String::from_utf8_lossy(&self.body)
            )
        })
    }
    pub fn value(&self) -> Value {
        self.json()
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    /// Asserts the status and returns self for chaining.
    #[track_caller]
    pub fn expect(self, status: StatusCode) -> Self {
        assert_eq!(self.status, status, "body: {}", self.text());
        self
    }
    /// The contract error code of a non-2xx answer.
    pub fn code(&self) -> String {
        self.value()["code"].as_str().unwrap_or("").to_owned()
    }
    pub fn set_cookie(&self, name: &str) -> Option<String> {
        self.headers
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .find_map(|v| {
                let (pair, _) = v.split_once(';').unwrap_or((v, ""));
                let (k, val) = pair.split_once('=')?;
                (k == name).then(|| val.to_owned())
            })
    }
}

pub fn test_config(public_url: &str, admin_dir: Option<PathBuf>) -> Config {
    let mut env: HashMap<String, String> = HashMap::new();
    env.insert("JAFARI_TEAM_PUBLIC_URL".into(), public_url.into());
    env.insert(
        "JAFARI_TEAM_DATABASE_URL".into(),
        "postgres://unused/test".into(),
    );
    env.insert("JAFARI_TEAM_SECRET".into(), SECRET.into());
    if let Some(dir) = admin_dir {
        env.insert(
            "JAFARI_TEAM_ADMIN_DIR".into(),
            dir.to_string_lossy().into_owned(),
        );
    }
    Config::from_sources(None, &env).unwrap()
}

impl App {
    /// A fresh space `acme` with its owner, over the in-memory store.
    pub async fn new() -> (Self, MemStore) {
        let store = MemStore::new();
        let app = Self::over(
            Arc::new(store.clone()),
            test_config("https://team.acme.test", None),
        )
        .await;
        (app, store)
    }

    pub async fn over(store: Arc<dyn Store>, config: Config) -> Self {
        let state = AppState::new(store, config).unwrap();
        let outcome = init_space(
            &state,
            InitParams {
                slug: "acme".into(),
                name: "Acme Team".into(),
                owner_login: "owner".into(),
                owner_email: OWNER_EMAIL.into(),
                owner_name: "The Owner".into(),
                owner_password: Some(OWNER_INITIAL_PASSWORD.into()),
            },
        )
        .await
        .unwrap();
        Self {
            router: http::router(state.clone()),
            state,
            owner_id: outcome.owner_id,
        }
    }

    pub async fn call(&self, call: Call) -> Reply {
        let mut req = Request::builder()
            .method(call.method.unwrap_or(Method::GET))
            .uri(&call.path);
        if let Some(t) = &call.bearer {
            req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        if !call.cookies.is_empty() {
            req = req.header(header::COOKIE, call.cookies.join("; "));
        }
        if let Some(t) = &call.csrf {
            req = req.header(CSRF_HEADER, t);
        }
        for (k, v) in &call.extra {
            req = req.header(k, v);
        }
        let body = match (call.raw_body, call.body) {
            (Some((content_type, bytes)), _) => {
                req = req.header(header::CONTENT_TYPE, content_type);
                Body::from(bytes)
            }
            (None, Some(json)) => {
                req = req.header(header::CONTENT_TYPE, "application/json");
                Body::from(serde_json::to_vec(&json).unwrap())
            }
            (None, None) => Body::empty(),
        };
        let response = self
            .router
            .clone()
            .oneshot(req.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec();
        Reply {
            status,
            headers,
            body,
        }
    }

    /// Adds a member straight into the store (no credentials) and opens a
    /// bearer session for them: the fast path for tests that are not about
    /// logging in.
    pub async fn member(&self, login: &str, role: Role) -> (MemberRow, Session) {
        let now = self.state.now();
        let row = MemberRow {
            id: new_id(),
            login: login.to_owned(),
            email: format!("{login}@acme.test"),
            display_name: login.to_owned(),
            role,
            active: true,
            idp_groups: vec![],
            created_at: now,
            last_seen_at: None,
            password_hash: None,
            must_change_password: false,
            totp_secret_sealed: None,
            totp_confirmed: false,
            totp_last_step: 0,
            oidc_subject: None,
            ext: crate::model::MemberExt::default(),
        };
        let mut tx = self.state.store.begin().await.unwrap();
        tx.member_insert(&row).await.unwrap();
        tx.commit().await.unwrap();
        let session = self.session_for(&row.id).await;
        (row, session)
    }

    pub async fn session_for(&self, member_id: &str) -> Session {
        let mut tx = self.state.store.begin().await.unwrap();
        let space = domain::space(tx.as_mut()).await.unwrap();
        let session =
            domain::create_session(tx.as_mut(), &space, member_id, "terminal", self.state.now())
                .await
                .unwrap();
        tx.commit().await.unwrap();
        session
    }

    pub async fn owner_session(&self) -> Session {
        self.session_for(&self.owner_id).await
    }

    pub async fn register_device(&self, session: &Session, name: &str) -> (Device, PrivateKey) {
        let key = jafari_team_ca::generate_ed25519(name).unwrap();
        let reply = self
            .call(
                post(
                    routes::DEVICES,
                    &RegisterDeviceRequest {
                        name: name.into(),
                        platform: "linux".into(),
                        public_key: key.public_key().to_openssh().unwrap(),
                    },
                )
                .bearer(&session.token),
            )
            .await
            .expect(StatusCode::OK);
        (reply.json(), key)
    }

    /// Nonce + proof + certificate request, as a Terminal does it.
    pub async fn request_certificate(
        &self,
        session: &Session,
        device: &Device,
        key: &PrivateKey,
    ) -> Reply {
        let nonce: CertNonce = self
            .call(post(routes::CERT_NONCE, &Value::Null).bearer(&session.token))
            .await
            .expect(StatusCode::OK)
            .json();
        let proof = jafari_team_ca::sign_proof(key, &session.id, &device.id, &nonce.nonce).unwrap();
        self.call(
            post(
                routes::CERTIFICATES,
                &CertificateRequest {
                    device_id: device.id.clone(),
                    nonce: nonce.nonce,
                    proof,
                },
            )
            .bearer(&session.token),
        )
        .await
    }

    pub async fn policy(&self, admin: &Session, input: &PolicyInput) -> Policy {
        self.call(post(routes::ADMIN_POLICIES, input).bearer(&admin.token))
            .await
            .expect(StatusCode::OK)
            .json()
    }

    pub async fn server(&self, admin: &Session, input: &TeamServerInput) -> TeamServer {
        self.call(post(routes::ADMIN_SERVERS, input).bearer(&admin.token))
            .await
            .expect(StatusCode::OK)
            .json()
    }
}

pub fn policy_for_roles(name: &str, roles: &[Role], envs: &[Environment]) -> PolicyInput {
    PolicyInput {
        name: name.into(),
        subjects: PolicySubjects {
            roles: roles.to_vec(),
            ..Default::default()
        },
        environments: envs.to_vec(),
        group_ids: vec![],
        ttl_secs: 8 * 3600,
        permit_port_forwarding: true,
        permit_agent_forwarding: false,
        source_addresses: vec![],
        enabled: true,
        requires_approval: false,
        approver_member_ids: vec![],
        max_request_secs: 0,
    }
}

pub fn server_input(name: &str, env: Environment, users: &[(&str, &[&str])]) -> TeamServerInput {
    TeamServerInput {
        name: name.into(),
        host: format!("{name}.acme.internal"),
        port: 22,
        environment: env,
        group_id: None,
        os_users: users
            .iter()
            .map(|(user, principals)| OsUser {
                user: (*user).into(),
                principals: principals.iter().map(|p| (*p).to_owned()).collect(),
            })
            .collect(),
        notes: String::new(),
        enforce_certificates_only: false,
        break_glass_users: vec![],
    }
}

pub fn path(template: &str, id: &str) -> String {
    template.replace("{id}", id)
}

/// RFC 4648 base32 decoder (tests turn an enrolment secret back into bytes).
pub fn base32_decode(s: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'2'..=b'7' => c - b'2' + 26,
            _ => panic!("not base32: {s}"),
        };
        acc = (acc << 5) | u32::from(v);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}
