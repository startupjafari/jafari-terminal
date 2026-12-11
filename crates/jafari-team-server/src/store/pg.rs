//! PostgreSQL store (TD-010/011). Runtime queries only: nothing here needs a
//! database at build time. Migrations are embedded in the binary.

use async_trait::async_trait;
use jafari_team_proto::AuditRecord;
use serde::Serialize;
use serde::de::DeserializeOwned;
use sqlx::postgres::{PgPool, PgPoolOptions, PgRow};
use sqlx::{Postgres, Row, Transaction};

use super::{Store, StoreError, StoreResult, Tx};
use crate::model::*;

#[path = "pg_gateway.rs"]
mod gateway;

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

fn e(err: sqlx::Error) -> StoreError {
    match &err {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            StoreError::Conflict(db.constraint().unwrap_or("unique").to_owned())
        }
        _ => StoreError::Db(err.to_string()),
    }
}

fn js<T: Serialize>(v: &T) -> StoreResult<String> {
    serde_json::to_string(v).map_err(|x| StoreError::Db(format!("encode: {x}")))
}

fn jp<T: DeserializeOwned>(s: &str) -> StoreResult<T> {
    serde_json::from_str(s).map_err(|x| StoreError::Db(format!("stored JSON: {x}")))
}

fn en<T: DeserializeOwned>(s: &str) -> StoreResult<T> {
    enum_parse(s).ok_or_else(|| StoreError::Db(format!("stored enum value `{s}`")))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SchemaState {
    /// Migrations of this binary are still to be applied.
    Behind,
    /// Exactly the schema this binary knows; the newest version applied.
    Current(i64),
    /// The database has a migration this binary does not know (the version).
    Ahead(i64),
}

#[derive(Clone, Debug)]
pub struct PgStore {
    pool: PgPool,
}

impl PgStore {
    pub async fn connect(url: &str, max_connections: u32) -> StoreResult<Self> {
        let pool = PgPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(std::time::Duration::from_secs(10))
            .connect(url)
            .await
            .map_err(e)?;
        Ok(Self { pool })
    }

    /// Applies pending migrations. sqlx takes an advisory lock, so several
    /// nodes starting together do not race.
    pub async fn migrate(&self) -> StoreResult<()> {
        MIGRATOR
            .run(&self.pool)
            .await
            .map_err(|x| StoreError::Db(format!("migration: {x}")))
    }

    /// How the database's schema relates to the migrations in this binary.
    pub async fn schema_state(&self) -> StoreResult<SchemaState> {
        let exists: bool = sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations') IS NOT NULL")
            .fetch_one(&self.pool)
            .await
            .map_err(e)?;
        if !exists {
            return Ok(SchemaState::Behind);
        }
        let applied: Vec<i64> =
            sqlx::query_scalar("SELECT version FROM _sqlx_migrations WHERE success")
                .fetch_all(&self.pool)
                .await
                .map_err(e)?;
        let known: Vec<i64> = MIGRATOR.iter().map(|m| m.version).collect();
        // A migration this binary has never heard of: a newer release has
        // been here. Running against it could misread or damage its data.
        if let Some(unknown) = applied.iter().find(|v| !known.contains(v)) {
            return Ok(SchemaState::Ahead(*unknown));
        }
        if known.iter().all(|v| applied.contains(v)) {
            Ok(SchemaState::Current(
                known.iter().copied().max().unwrap_or(0),
            ))
        } else {
            Ok(SchemaState::Behind)
        }
    }

    /// Whether the schema is exactly the one this binary was built for.
    pub async fn schema_current(&self) -> StoreResult<bool> {
        Ok(matches!(
            self.schema_state().await?,
            SchemaState::Current(_)
        ))
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }
}

#[async_trait]
impl Store for PgStore {
    async fn begin(&self) -> StoreResult<Box<dyn Tx>> {
        Ok(Box::new(PgTx {
            tx: self.pool.begin().await.map_err(e)?,
        }))
    }
    async fn schema_version(&self) -> StoreResult<i64> {
        match self.schema_state().await? {
            SchemaState::Current(v) => Ok(v),
            other => Err(StoreError::Db(format!("schema is not current: {other:?}"))),
        }
    }
}

#[allow(missing_debug_implementations)]
pub struct PgTx {
    tx: Transaction<'static, Postgres>,
}

const SPACE_COLS: &str = "id, slug, name, require_device_approval, personal_servers_allowed, \
    session_ttl_secs, oidc, siem, next_serial, krl_version, config_version, ca_version, created_at, \
    ext";

fn space_from(r: &PgRow) -> StoreResult<SpaceRow> {
    let oidc: Option<String> = r.try_get("oidc").map_err(e)?;
    let siem: Option<String> = r.try_get("siem").map_err(e)?;
    Ok(SpaceRow {
        id: r.try_get("id").map_err(e)?,
        slug: r.try_get("slug").map_err(e)?,
        name: r.try_get("name").map_err(e)?,
        require_device_approval: r.try_get("require_device_approval").map_err(e)?,
        personal_servers_allowed: r.try_get("personal_servers_allowed").map_err(e)?,
        session_ttl_secs: r.try_get("session_ttl_secs").map_err(e)?,
        oidc: oidc.as_deref().map(jp).transpose()?,
        siem: siem.as_deref().map(jp).transpose()?,
        next_serial: r.try_get("next_serial").map_err(e)?,
        krl_version: r.try_get("krl_version").map_err(e)?,
        config_version: r.try_get("config_version").map_err(e)?,
        ca_version: r.try_get("ca_version").map_err(e)?,
        created_at: r.try_get("created_at").map_err(e)?,
        ext: jp(&r.try_get::<String, _>("ext").map_err(e)?)?,
    })
}

fn ca_from(r: &PgRow) -> StoreResult<CaRow> {
    Ok(CaRow {
        id: r.try_get("id").map_err(e)?,
        kind: r.try_get("kind").map_err(e)?,
        public_key: r.try_get("public_key").map_err(e)?,
        fingerprint: r.try_get("fingerprint").map_err(e)?,
        signer: r.try_get("signer").map_err(e)?,
        sealed_key: r.try_get("sealed_key").map_err(e)?,
        created_at: r.try_get("created_at").map_err(e)?,
        active: r.try_get("active").map_err(e)?,
        retired_at: r.try_get("retired_at").map_err(e)?,
        signer_ref: r.try_get("signer_ref").map_err(e)?,
    })
}

const MEMBER_COLS: &str = "id, login, email, display_name, role, active, idp_groups, created_at, \
    last_seen_at, password_hash, must_change_password, totp_secret_sealed, totp_confirmed, \
    totp_last_step, oidc_subject, ext";

fn member_from(r: &PgRow) -> StoreResult<MemberRow> {
    let role: String = r.try_get("role").map_err(e)?;
    let groups: String = r.try_get("idp_groups").map_err(e)?;
    Ok(MemberRow {
        id: r.try_get("id").map_err(e)?,
        login: r.try_get("login").map_err(e)?,
        email: r.try_get("email").map_err(e)?,
        display_name: r.try_get("display_name").map_err(e)?,
        role: en(&role)?,
        active: r.try_get("active").map_err(e)?,
        idp_groups: jp(&groups)?,
        created_at: r.try_get("created_at").map_err(e)?,
        last_seen_at: r.try_get("last_seen_at").map_err(e)?,
        password_hash: r.try_get("password_hash").map_err(e)?,
        must_change_password: r.try_get("must_change_password").map_err(e)?,
        totp_secret_sealed: r.try_get("totp_secret_sealed").map_err(e)?,
        totp_confirmed: r.try_get("totp_confirmed").map_err(e)?,
        totp_last_step: r.try_get("totp_last_step").map_err(e)?,
        oidc_subject: r.try_get("oidc_subject").map_err(e)?,
        ext: jp(&r.try_get::<String, _>("ext").map_err(e)?)?,
    })
}

fn session_from(r: &PgRow) -> StoreResult<SessionRow> {
    Ok(SessionRow {
        id: r.try_get("id").map_err(e)?,
        member_id: r.try_get("member_id").map_err(e)?,
        token_hash: r.try_get("token_hash").map_err(e)?,
        client: r.try_get("client").map_err(e)?,
        created_at: r.try_get("created_at").map_err(e)?,
        expires_at: r.try_get("expires_at").map_err(e)?,
        revoked_at: r.try_get("revoked_at").map_err(e)?,
        device_id: r.try_get("device_id").map_err(e)?,
    })
}

fn login_from(r: &PgRow) -> StoreResult<LoginRow> {
    let status: String = r.try_get("status").map_err(e)?;
    Ok(LoginRow {
        id: r.try_get("id").map_err(e)?,
        poll_hash: r.try_get("poll_hash").map_err(e)?,
        user_code: r.try_get("user_code").map_err(e)?,
        client: r.try_get("client").map_err(e)?,
        client_version: r.try_get("client_version").map_err(e)?,
        status: en(&status)?,
        member_id: r.try_get("member_id").map_err(e)?,
        created_at: r.try_get("created_at").map_err(e)?,
        expires_at: r.try_get("expires_at").map_err(e)?,
        consumed: r.try_get("consumed").map_err(e)?,
        requester_ip: r.try_get("requester_ip").map_err(e)?,
        ext: jp(&r.try_get::<String, _>("ext").map_err(e)?)?,
    })
}

fn device_from(r: &PgRow) -> StoreResult<DeviceRow> {
    let status: String = r.try_get("status").map_err(e)?;
    Ok(DeviceRow {
        id: r.try_get("id").map_err(e)?,
        member_id: r.try_get("member_id").map_err(e)?,
        name: r.try_get("name").map_err(e)?,
        platform: r.try_get("platform").map_err(e)?,
        public_key: r.try_get("public_key").map_err(e)?,
        fingerprint: r.try_get("fingerprint").map_err(e)?,
        status: en(&status)?,
        created_at: r.try_get("created_at").map_err(e)?,
        last_certificate_at: r.try_get("last_certificate_at").map_err(e)?,
    })
}

fn group_from(r: &PgRow) -> StoreResult<GroupRow> {
    Ok(GroupRow {
        id: r.try_get("id").map_err(e)?,
        name: r.try_get("name").map_err(e)?,
        principal: r.try_get("principal").map_err(e)?,
    })
}

fn server_from(r: &PgRow) -> StoreResult<ServerRow> {
    let env: String = r.try_get("environment").map_err(e)?;
    let os_users: String = r.try_get("os_users").map_err(e)?;
    let port: i32 = r.try_get("port").map_err(e)?;
    Ok(ServerRow {
        id: r.try_get("id").map_err(e)?,
        name: r.try_get("name").map_err(e)?,
        host: r.try_get("host").map_err(e)?,
        port: u16::try_from(port).map_err(|_| StoreError::Db("stored port".into()))?,
        environment: en(&env)?,
        group_id: r.try_get("group_id").map_err(e)?,
        os_users: jp(&os_users)?,
        notes: r.try_get("notes").map_err(e)?,
        created_at: r.try_get("created_at").map_err(e)?,
        config_version: r.try_get("config_version").map_err(e)?,
        agent_token_hash: r.try_get("agent_token_hash").map_err(e)?,
        host_public_key: r.try_get("host_public_key").map_err(e)?,
        host_certificate: r.try_get("host_certificate").map_err(e)?,
        host_cert_expires_at: r.try_get("host_cert_expires_at").map_err(e)?,
        agent_last_seen_at: r.try_get("agent_last_seen_at").map_err(e)?,
        agent_krl_version: r.try_get("agent_krl_version").map_err(e)?,
        agent_config_version: r.try_get("agent_config_version").map_err(e)?,
        sshd_version: r.try_get("sshd_version").map_err(e)?,
        agent_version: r.try_get("agent_version").map_err(e)?,
        agent_error: r.try_get("agent_error").map_err(e)?,
        sshd_ok: r.try_get("sshd_ok").map_err(e)?,
        agent_event_seq: r.try_get("agent_event_seq").map_err(e)?,
        ext: jp(&r.try_get::<String, _>("ext").map_err(e)?)?,
    })
}

fn audit_from(r: &PgRow) -> StoreResult<AuditRecord> {
    let seq: i64 = r.try_get("seq").map_err(e)?;
    let env: Option<String> = r.try_get("environment").map_err(e)?;
    let details: String = r.try_get("details").map_err(e)?;
    Ok(AuditRecord {
        seq: seq as u64,
        at: r.try_get("at").map_err(e)?,
        source: r.try_get("source").map_err(e)?,
        kind: r.try_get("kind").map_err(e)?,
        member_id: r.try_get("member_id").map_err(e)?,
        member_login: r.try_get("member_login").map_err(e)?,
        device_id: r.try_get("device_id").map_err(e)?,
        server_id: r.try_get("server_id").map_err(e)?,
        server_name: r.try_get("server_name").map_err(e)?,
        environment: env.as_deref().map(en).transpose()?,
        details: jp(&details)?,
        hash: r.try_get("hash").map_err(e)?,
    })
}

const AUDIT_COLS: &str = "seq, at, source, kind, member_id, member_login, device_id, server_id, \
    server_name, environment, details, hash";

impl PgTx {
    async fn space_query(&mut self, lock: bool) -> StoreResult<Option<SpaceRow>> {
        let sql = if lock {
            format!("SELECT {SPACE_COLS} FROM space FOR UPDATE")
        } else {
            format!("SELECT {SPACE_COLS} FROM space")
        };
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(space_from).transpose()
    }

    async fn member_where(&mut self, cond: &str, arg: &str) -> StoreResult<Option<MemberRow>> {
        let sql = format!("SELECT {MEMBER_COLS} FROM members WHERE {cond}");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(arg)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(member_from).transpose()
    }

    async fn server_where(&mut self, cond: &str, arg: &str) -> StoreResult<Option<ServerRow>> {
        let sql = format!("SELECT * FROM servers WHERE {cond}");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(arg)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(server_from).transpose()
    }
}

#[async_trait]
impl Tx for PgTx {
    async fn commit(self: Box<Self>) -> StoreResult<()> {
        self.tx.commit().await.map_err(e)
    }

    async fn space(&mut self) -> StoreResult<Option<SpaceRow>> {
        self.space_query(false).await
    }
    async fn space_lock(&mut self) -> StoreResult<Option<SpaceRow>> {
        self.space_query(true).await
    }
    async fn space_insert(&mut self, s: &SpaceRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO space (id, slug, name, require_device_approval, personal_servers_allowed, \
             session_ttl_secs, oidc, siem, next_serial, krl_version, config_version, ca_version, \
             created_at, ext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
        )
        .bind(&s.id)
        .bind(&s.slug)
        .bind(&s.name)
        .bind(s.require_device_approval)
        .bind(s.personal_servers_allowed)
        .bind(s.session_ttl_secs)
        .bind(s.oidc.as_ref().map(js).transpose()?)
        .bind(s.siem.as_ref().map(js).transpose()?)
        .bind(s.next_serial)
        .bind(s.krl_version)
        .bind(s.config_version)
        .bind(s.ca_version)
        .bind(s.created_at)
        .bind(js(&s.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn space_update(&mut self, s: &SpaceRow) -> StoreResult<()> {
        sqlx::query(
            "UPDATE space SET name=$1, require_device_approval=$2, personal_servers_allowed=$3, \
             session_ttl_secs=$4, oidc=$5, siem=$6, next_serial=$7, krl_version=$8, \
             config_version=$9, ca_version=$10, ext=$11",
        )
        .bind(&s.name)
        .bind(s.require_device_approval)
        .bind(s.personal_servers_allowed)
        .bind(s.session_ttl_secs)
        .bind(s.oidc.as_ref().map(js).transpose()?)
        .bind(s.siem.as_ref().map(js).transpose()?)
        .bind(s.next_serial)
        .bind(s.krl_version)
        .bind(s.config_version)
        .bind(s.ca_version)
        .bind(js(&s.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }

    async fn ca_insert(&mut self, c: &CaRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO cas (id, kind, public_key, fingerprint, signer, sealed_key, created_at, \
             active, signer_ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(&c.id)
        .bind(&c.kind)
        .bind(&c.public_key)
        .bind(&c.fingerprint)
        .bind(&c.signer)
        .bind(&c.sealed_key)
        .bind(c.created_at)
        .bind(c.active)
        .bind(&c.signer_ref)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn ca_update(&mut self, c: &CaRow) -> StoreResult<()> {
        sqlx::query("UPDATE cas SET active=$2, retired_at=$3, sealed_key=$4 WHERE id=$1")
            .bind(&c.id)
            .bind(c.active)
            .bind(c.retired_at)
            .bind(&c.sealed_key)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn cas(&mut self) -> StoreResult<Vec<CaRow>> {
        let rows = sqlx::query("SELECT * FROM cas ORDER BY created_at, id")
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(ca_from).collect()
    }

    async fn member_insert(&mut self, m: &MemberRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO members (id, login, email, display_name, role, active, idp_groups, \
             created_at, last_seen_at, password_hash, must_change_password, totp_secret_sealed, \
             totp_confirmed, totp_last_step, oidc_subject, ext) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)",
        )
        .bind(&m.id)
        .bind(&m.login)
        .bind(&m.email)
        .bind(&m.display_name)
        .bind(enum_str(&m.role))
        .bind(m.active)
        .bind(js(&m.idp_groups)?)
        .bind(m.created_at)
        .bind(m.last_seen_at)
        .bind(&m.password_hash)
        .bind(m.must_change_password)
        .bind(&m.totp_secret_sealed)
        .bind(m.totp_confirmed)
        .bind(m.totp_last_step)
        .bind(&m.oidc_subject)
        .bind(js(&m.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn member_update(&mut self, m: &MemberRow) -> StoreResult<()> {
        sqlx::query(
            "UPDATE members SET login=$2, email=$3, display_name=$4, role=$5, active=$6, \
             idp_groups=$7, password_hash=$8, must_change_password=$9, \
             totp_secret_sealed=$10, totp_confirmed=$11, totp_last_step=$12, oidc_subject=$13, \
             ext=$14 WHERE id=$1",
        )
        .bind(&m.id)
        .bind(&m.login)
        .bind(&m.email)
        .bind(&m.display_name)
        .bind(enum_str(&m.role))
        .bind(m.active)
        .bind(js(&m.idp_groups)?)
        .bind(&m.password_hash)
        .bind(m.must_change_password)
        .bind(&m.totp_secret_sealed)
        .bind(m.totp_confirmed)
        .bind(m.totp_last_step)
        .bind(&m.oidc_subject)
        .bind(js(&m.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn member_get(&mut self, id: &str) -> StoreResult<Option<MemberRow>> {
        self.member_where("id = $1", id).await
    }
    async fn member_lock(&mut self, id: &str) -> StoreResult<Option<MemberRow>> {
        self.member_where("id = $1 FOR UPDATE", id).await
    }
    async fn member_touch(&mut self, id: &str, now: i64) -> StoreResult<()> {
        sqlx::query("UPDATE members SET last_seen_at = $2 WHERE id = $1")
            .bind(id)
            .bind(now)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn member_by_email(&mut self, email: &str) -> StoreResult<Option<MemberRow>> {
        self.member_where("lower(email) = lower($1) FOR UPDATE", email)
            .await
    }
    async fn member_by_login(&mut self, login: &str) -> StoreResult<Option<MemberRow>> {
        self.member_where("login = $1", login).await
    }
    async fn member_by_oidc_subject(&mut self, subject: &str) -> StoreResult<Option<MemberRow>> {
        self.member_where("oidc_subject = $1 FOR UPDATE", subject)
            .await
    }
    async fn members(&mut self) -> StoreResult<Vec<MemberRow>> {
        let sql = format!("SELECT {MEMBER_COLS} FROM members ORDER BY login");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(member_from).collect()
    }

    async fn session_insert(&mut self, s: &SessionRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO sessions (id, member_id, token_hash, client, created_at, expires_at, \
             revoked_at, device_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        )
        .bind(&s.id)
        .bind(&s.member_id)
        .bind(&s.token_hash)
        .bind(&s.client)
        .bind(s.created_at)
        .bind(s.expires_at)
        .bind(s.revoked_at)
        .bind(&s.device_id)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn session_by_token_hash(&mut self, hash: &str) -> StoreResult<Option<SessionRow>> {
        let row = sqlx::query("SELECT * FROM sessions WHERE token_hash = $1")
            .bind(hash)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(session_from).transpose()
    }
    async fn session_revoke(&mut self, id: &str, now: i64) -> StoreResult<()> {
        sqlx::query("UPDATE sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL")
            .bind(id)
            .bind(now)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn sessions_revoke_for_member(&mut self, member_id: &str, now: i64) -> StoreResult<()> {
        sqlx::query(
            "UPDATE sessions SET revoked_at = $2 WHERE member_id = $1 AND revoked_at IS NULL",
        )
        .bind(member_id)
        .bind(now)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn sessions_revoke_for_device(&mut self, device_id: &str, now: i64) -> StoreResult<()> {
        sqlx::query(
            "UPDATE sessions SET revoked_at = $2 WHERE device_id = $1 AND revoked_at IS NULL",
        )
        .bind(device_id)
        .bind(now)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn session_bind_device(&mut self, id: &str, device_id: &str) -> StoreResult<()> {
        sqlx::query("UPDATE sessions SET device_id = $2 WHERE id = $1 AND device_id IS NULL")
            .bind(id)
            .bind(device_id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn sessions_clamp_ttl(&mut self, ttl_secs: i64) -> StoreResult<()> {
        sqlx::query(
            "UPDATE sessions SET expires_at = created_at + $1 WHERE expires_at > created_at + $1",
        )
        .bind(ttl_secs)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }

    async fn login_insert(&mut self, l: &LoginRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO logins (id, poll_hash, user_code, client, client_version, status, \
             member_id, created_at, expires_at, consumed, requester_ip, ext) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        )
        .bind(&l.id)
        .bind(&l.poll_hash)
        .bind(&l.user_code)
        .bind(&l.client)
        .bind(&l.client_version)
        .bind(enum_str(&l.status))
        .bind(&l.member_id)
        .bind(l.created_at)
        .bind(l.expires_at)
        .bind(l.consumed)
        .bind(&l.requester_ip)
        .bind(js(&l.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn login_get(&mut self, id: &str) -> StoreResult<Option<LoginRow>> {
        let row = sqlx::query("SELECT * FROM logins WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(login_from).transpose()
    }
    async fn login_by_poll_hash(&mut self, hash: &str) -> StoreResult<Option<LoginRow>> {
        let row = sqlx::query("SELECT * FROM logins WHERE poll_hash = $1 FOR UPDATE")
            .bind(hash)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(login_from).transpose()
    }
    async fn login_update(&mut self, l: &LoginRow) -> StoreResult<()> {
        sqlx::query(
            "UPDATE logins SET status=$2, member_id=$3, consumed=$4, expires_at=$5, ext=$6 \
             WHERE id=$1",
        )
        .bind(&l.id)
        .bind(enum_str(&l.status))
        .bind(&l.member_id)
        .bind(l.consumed)
        .bind(l.expires_at)
        .bind(js(&l.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn logins_pending_for_ip(&mut self, ip: &str, now: i64) -> StoreResult<Vec<LoginRow>> {
        let rows = sqlx::query(
            "SELECT * FROM logins WHERE requester_ip = $1 AND status = 'pending' \
             AND expires_at > $2 ORDER BY created_at, id FOR UPDATE",
        )
        .bind(ip)
        .bind(now)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(e)?;
        rows.iter().map(login_from).collect()
    }

    async fn oidc_state_insert(&mut self, s: &OidcStateRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO oidc_states (state_hash, nonce, verifier, login_id, expires_at) \
             VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(&s.state_hash)
        .bind(&s.nonce)
        .bind(&s.verifier)
        .bind(&s.login_id)
        .bind(s.expires_at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn oidc_state_take(&mut self, state_hash: &str) -> StoreResult<Option<OidcStateRow>> {
        let row = sqlx::query("DELETE FROM oidc_states WHERE state_hash = $1 RETURNING *")
            .bind(state_hash)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.map(|r| {
            Ok(OidcStateRow {
                state_hash: r.try_get("state_hash").map_err(e)?,
                nonce: r.try_get("nonce").map_err(e)?,
                verifier: r.try_get("verifier").map_err(e)?,
                login_id: r.try_get("login_id").map_err(e)?,
                expires_at: r.try_get("expires_at").map_err(e)?,
            })
        })
        .transpose()
    }

    async fn throttle_get(&mut self, key: &str) -> StoreResult<Option<ThrottleRow>> {
        let row = sqlx::query("SELECT * FROM throttle WHERE key = $1 FOR UPDATE")
            .bind(key)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.map(|r| {
            Ok(ThrottleRow {
                key: r.try_get("key").map_err(e)?,
                failures: r.try_get("failures").map_err(e)?,
                last_failure_at: r.try_get("last_failure_at").map_err(e)?,
                locked_until: r.try_get("locked_until").map_err(e)?,
            })
        })
        .transpose()
    }
    async fn throttle_put(&mut self, t: &ThrottleRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO throttle (key, failures, last_failure_at, locked_until) \
             VALUES ($1,$2,$3,$4) ON CONFLICT (key) DO UPDATE SET failures = EXCLUDED.failures, \
             last_failure_at = EXCLUDED.last_failure_at, locked_until = EXCLUDED.locked_until",
        )
        .bind(&t.key)
        .bind(t.failures)
        .bind(t.last_failure_at)
        .bind(t.locked_until)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn throttle_delete(&mut self, key: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM throttle WHERE key = $1")
            .bind(key)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }

    async fn device_insert(&mut self, d: &DeviceRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO devices (id, member_id, name, platform, public_key, fingerprint, status, \
             created_at, last_certificate_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(&d.id)
        .bind(&d.member_id)
        .bind(&d.name)
        .bind(&d.platform)
        .bind(&d.public_key)
        .bind(&d.fingerprint)
        .bind(enum_str(&d.status))
        .bind(d.created_at)
        .bind(d.last_certificate_at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn device_update(&mut self, d: &DeviceRow) -> StoreResult<()> {
        sqlx::query("UPDATE devices SET status=$2, last_certificate_at=$3 WHERE id=$1")
            .bind(&d.id)
            .bind(enum_str(&d.status))
            .bind(d.last_certificate_at)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn device_get(&mut self, id: &str) -> StoreResult<Option<DeviceRow>> {
        let row = sqlx::query("SELECT * FROM devices WHERE id = $1 FOR UPDATE")
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(device_from).transpose()
    }
    async fn device_by_fingerprint(&mut self, fingerprint: &str) -> StoreResult<Option<DeviceRow>> {
        let row = sqlx::query("SELECT * FROM devices WHERE fingerprint = $1")
            .bind(fingerprint)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(device_from).transpose()
    }
    async fn devices(&mut self) -> StoreResult<Vec<DeviceRow>> {
        let rows = sqlx::query("SELECT * FROM devices ORDER BY created_at, id")
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(device_from).collect()
    }
    async fn devices_for_member(&mut self, member_id: &str) -> StoreResult<Vec<DeviceRow>> {
        let rows =
            sqlx::query("SELECT * FROM devices WHERE member_id = $1 ORDER BY created_at, id")
                .bind(member_id)
                .fetch_all(&mut *self.tx)
                .await
                .map_err(e)?;
        rows.iter().map(device_from).collect()
    }

    async fn nonce_insert(&mut self, n: &NonceRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO cert_nonces (nonce_hash, session_id, expires_at) VALUES ($1,$2,$3)",
        )
        .bind(&n.nonce_hash)
        .bind(&n.session_id)
        .bind(n.expires_at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn nonce_take(&mut self, nonce_hash: &str) -> StoreResult<Option<NonceRow>> {
        let row = sqlx::query("DELETE FROM cert_nonces WHERE nonce_hash = $1 RETURNING *")
            .bind(nonce_hash)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.map(|r| {
            Ok(NonceRow {
                nonce_hash: r.try_get("nonce_hash").map_err(e)?,
                session_id: r.try_get("session_id").map_err(e)?,
                expires_at: r.try_get("expires_at").map_err(e)?,
            })
        })
        .transpose()
    }
    async fn certificate_insert(&mut self, c: &CertificateRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO certificates (serial, member_id, device_id, key_id, principals, \
             valid_after, valid_before, issued_at, ca_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        )
        .bind(c.serial)
        .bind(&c.member_id)
        .bind(&c.device_id)
        .bind(&c.key_id)
        .bind(js(&c.principals)?)
        .bind(c.valid_after)
        .bind(c.valid_before)
        .bind(c.issued_at)
        .bind(&c.ca_id)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn certificate_get(&mut self, serial: i64) -> StoreResult<Option<CertificateRow>> {
        let row = sqlx::query("SELECT * FROM certificates WHERE serial = $1")
            .bind(serial)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.map(|r| {
            let principals: String = r.try_get("principals").map_err(e)?;
            Ok(CertificateRow {
                serial: r.try_get("serial").map_err(e)?,
                member_id: r.try_get("member_id").map_err(e)?,
                device_id: r.try_get("device_id").map_err(e)?,
                key_id: r.try_get("key_id").map_err(e)?,
                principals: jp(&principals)?,
                valid_after: r.try_get("valid_after").map_err(e)?,
                valid_before: r.try_get("valid_before").map_err(e)?,
                issued_at: r.try_get("issued_at").map_err(e)?,
                ca_id: r.try_get("ca_id").map_err(e)?,
            })
        })
        .transpose()
    }
    async fn certificates_latest_expiry(&mut self, device_id: &str) -> StoreResult<Option<i64>> {
        sqlx::query_scalar("SELECT max(valid_before) FROM certificates WHERE device_id = $1")
            .bind(device_id)
            .fetch_one(&mut *self.tx)
            .await
            .map_err(e)
    }

    async fn group_insert(&mut self, g: &GroupRow) -> StoreResult<()> {
        sqlx::query("INSERT INTO server_groups (id, name, principal) VALUES ($1,$2,$3)")
            .bind(&g.id)
            .bind(&g.name)
            .bind(&g.principal)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn group_update(&mut self, g: &GroupRow) -> StoreResult<()> {
        sqlx::query("UPDATE server_groups SET name=$2, principal=$3 WHERE id=$1")
            .bind(&g.id)
            .bind(&g.name)
            .bind(&g.principal)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn group_delete(&mut self, id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM server_groups WHERE id = $1")
            .bind(id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn group_get(&mut self, id: &str) -> StoreResult<Option<GroupRow>> {
        let row = sqlx::query("SELECT * FROM server_groups WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        row.as_ref().map(group_from).transpose()
    }
    async fn groups(&mut self) -> StoreResult<Vec<GroupRow>> {
        let rows = sqlx::query("SELECT * FROM server_groups ORDER BY name")
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(group_from).collect()
    }
    async fn certificates_latest_expiry_for_ca(
        &mut self,
        ca_id: &str,
        with_unattributed: bool,
        now: i64,
    ) -> StoreResult<Option<i64>> {
        // Revoked certificates do not count (D-46): by serial, or by the
        // device key revoked outright.
        sqlx::query_scalar(
            "SELECT max(c.valid_before) FROM certificates c \
             WHERE (c.ca_id = $1 OR ($2 AND c.ca_id IS NULL)) \
             AND NOT EXISTS (SELECT 1 FROM krl_entries k \
                 WHERE k.serial = c.serial AND k.expires_at > $3) \
             AND NOT EXISTS (SELECT 1 FROM devices d JOIN krl_entries k \
                 ON k.public_key = d.public_key \
                 WHERE d.id = c.device_id AND k.expires_at > $3)",
        )
        .bind(ca_id)
        .bind(with_unattributed)
        .bind(now)
        .fetch_one(&mut *self.tx)
        .await
        .map_err(e)
    }

    async fn server_insert(&mut self, s: &ServerRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO servers (id, name, host, port, environment, group_id, os_users, notes, \
             created_at, config_version, agent_token_hash, host_public_key, host_certificate, \
             host_cert_expires_at, agent_last_seen_at, agent_krl_version, agent_config_version, \
             sshd_version, agent_version, agent_error, sshd_ok, agent_event_seq, ext) VALUES \
             ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)",
        )
        .bind(&s.id)
        .bind(&s.name)
        .bind(&s.host)
        .bind(i32::from(s.port))
        .bind(enum_str(&s.environment))
        .bind(&s.group_id)
        .bind(js(&s.os_users)?)
        .bind(&s.notes)
        .bind(s.created_at)
        .bind(s.config_version)
        .bind(&s.agent_token_hash)
        .bind(&s.host_public_key)
        .bind(&s.host_certificate)
        .bind(s.host_cert_expires_at)
        .bind(s.agent_last_seen_at)
        .bind(s.agent_krl_version)
        .bind(s.agent_config_version)
        .bind(&s.sshd_version)
        .bind(&s.agent_version)
        .bind(&s.agent_error)
        .bind(s.sshd_ok)
        .bind(s.agent_event_seq)
        .bind(js(&s.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn server_update(&mut self, s: &ServerRow) -> StoreResult<()> {
        sqlx::query(
            "UPDATE servers SET name=$2, host=$3, port=$4, environment=$5, group_id=$6, \
             os_users=$7, notes=$8, config_version=$9, agent_token_hash=$10, host_public_key=$11, \
             host_certificate=$12, host_cert_expires_at=$13, agent_last_seen_at=$14, \
             agent_krl_version=$15, agent_config_version=$16, sshd_version=$17, agent_version=$18, \
             agent_error=$19, sshd_ok=$20, agent_event_seq=$21, ext=$22 WHERE id=$1",
        )
        .bind(&s.id)
        .bind(&s.name)
        .bind(&s.host)
        .bind(i32::from(s.port))
        .bind(enum_str(&s.environment))
        .bind(&s.group_id)
        .bind(js(&s.os_users)?)
        .bind(&s.notes)
        .bind(s.config_version)
        .bind(&s.agent_token_hash)
        .bind(&s.host_public_key)
        .bind(&s.host_certificate)
        .bind(s.host_cert_expires_at)
        .bind(s.agent_last_seen_at)
        .bind(s.agent_krl_version)
        .bind(s.agent_config_version)
        .bind(&s.sshd_version)
        .bind(&s.agent_version)
        .bind(&s.agent_error)
        .bind(s.sshd_ok)
        .bind(s.agent_event_seq)
        .bind(js(&s.ext)?)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn server_delete(&mut self, id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM servers WHERE id = $1")
            .bind(id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn server_get(&mut self, id: &str) -> StoreResult<Option<ServerRow>> {
        self.server_where("id = $1 FOR UPDATE", id).await
    }
    async fn server_by_agent_token_hash(&mut self, hash: &str) -> StoreResult<Option<ServerRow>> {
        self.server_where("agent_token_hash = $1 FOR UPDATE", hash)
            .await
    }
    async fn servers(&mut self) -> StoreResult<Vec<ServerRow>> {
        let rows = sqlx::query("SELECT * FROM servers ORDER BY name")
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(server_from).collect()
    }

    async fn enroll_token_insert(&mut self, t: &EnrollTokenRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO enroll_tokens (token_hash, server_id, expires_at, used_at) \
             VALUES ($1,$2,$3,$4)",
        )
        .bind(&t.token_hash)
        .bind(&t.server_id)
        .bind(t.expires_at)
        .bind(t.used_at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn enroll_token_take(
        &mut self,
        token_hash: &str,
        now: i64,
    ) -> StoreResult<Option<EnrollTokenRow>> {
        let row = sqlx::query(
            "UPDATE enroll_tokens SET used_at = $2 WHERE token_hash = $1 AND used_at IS NULL \
             AND expires_at > $2 RETURNING *",
        )
        .bind(token_hash)
        .bind(now)
        .fetch_optional(&mut *self.tx)
        .await
        .map_err(e)?;
        row.map(|r| {
            Ok(EnrollTokenRow {
                token_hash: r.try_get("token_hash").map_err(e)?,
                server_id: r.try_get("server_id").map_err(e)?,
                expires_at: r.try_get("expires_at").map_err(e)?,
                used_at: r.try_get("used_at").map_err(e)?,
            })
        })
        .transpose()
    }

    async fn policy_insert(&mut self, p: &PolicyRow) -> StoreResult<()> {
        sqlx::query("INSERT INTO policies (id, name, body) VALUES ($1,$2,$3)")
            .bind(&p.id)
            .bind(&p.name)
            .bind(js(p)?)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn policy_update(&mut self, p: &PolicyRow) -> StoreResult<()> {
        sqlx::query("UPDATE policies SET name=$2, body=$3 WHERE id=$1")
            .bind(&p.id)
            .bind(&p.name)
            .bind(js(p)?)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn policy_delete(&mut self, id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM policies WHERE id = $1")
            .bind(id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn policy_get(&mut self, id: &str) -> StoreResult<Option<PolicyRow>> {
        let body: Option<String> = sqlx::query_scalar("SELECT body FROM policies WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)?;
        body.as_deref().map(jp).transpose()
    }
    async fn policies(&mut self) -> StoreResult<Vec<PolicyRow>> {
        let rows: Vec<String> = sqlx::query_scalar("SELECT body FROM policies ORDER BY name")
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(|b| jp(b)).collect()
    }

    async fn revocation_insert(&mut self, r: &RevocationRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO revocations (id, kind, target, reason, by_member_id, at, krl_version) \
             VALUES ($1,$2,$3,$4,$5,$6,$7)",
        )
        .bind(&r.id)
        .bind(enum_str(&r.kind))
        .bind(&r.target)
        .bind(&r.reason)
        .bind(&r.by_member_id)
        .bind(r.at)
        .bind(r.krl_version as i64)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn revocations(&mut self) -> StoreResult<Vec<RevocationRow>> {
        let rows = sqlx::query("SELECT * FROM revocations ORDER BY krl_version DESC, at DESC")
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter()
            .map(|r| {
                let kind: String = r.try_get("kind").map_err(e)?;
                let version: i64 = r.try_get("krl_version").map_err(e)?;
                Ok(RevocationRow {
                    id: r.try_get("id").map_err(e)?,
                    kind: en(&kind)?,
                    target: r.try_get("target").map_err(e)?,
                    reason: r.try_get("reason").map_err(e)?,
                    by_member_id: r.try_get("by_member_id").map_err(e)?,
                    at: r.try_get("at").map_err(e)?,
                    krl_version: version as u64,
                })
            })
            .collect()
    }
    async fn krl_entry_insert(&mut self, k: &KrlEntryRow) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO krl_entries (id, revocation_id, serial, public_key, expires_at) \
             VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(&k.id)
        .bind(&k.revocation_id)
        .bind(k.serial)
        .bind(&k.public_key)
        .bind(k.expires_at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn krl_entries_active(&mut self, now: i64) -> StoreResult<Vec<KrlEntryRow>> {
        let rows = sqlx::query("SELECT * FROM krl_entries WHERE expires_at > $1 ORDER BY id")
            .bind(now)
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter()
            .map(|r| {
                Ok(KrlEntryRow {
                    id: r.try_get("id").map_err(e)?,
                    revocation_id: r.try_get("revocation_id").map_err(e)?,
                    serial: r.try_get("serial").map_err(e)?,
                    public_key: r.try_get("public_key").map_err(e)?,
                    expires_at: r.try_get("expires_at").map_err(e)?,
                })
            })
            .collect()
    }

    async fn audit_head_lock(&mut self) -> StoreResult<(i64, String)> {
        let row = sqlx::query("SELECT seq, hash FROM audit_head FOR UPDATE")
            .fetch_one(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok((
            row.try_get("seq").map_err(e)?,
            row.try_get("hash").map_err(e)?,
        ))
    }
    async fn audit_head(&mut self) -> StoreResult<(i64, String)> {
        let row = sqlx::query("SELECT seq, hash FROM audit_head")
            .fetch_one(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok((
            row.try_get("seq").map_err(e)?,
            row.try_get("hash").map_err(e)?,
        ))
    }
    async fn audit_insert(&mut self, a: &AuditRecord) -> StoreResult<()> {
        // `details` is stored exactly as hashed (crate::audit::canonical_json).
        sqlx::query(
            "INSERT INTO audit (seq, at, source, kind, member_id, member_login, device_id, \
             server_id, server_name, environment, details, hash) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        )
        .bind(a.seq as i64)
        .bind(a.at)
        .bind(&a.source)
        .bind(&a.kind)
        .bind(&a.member_id)
        .bind(&a.member_login)
        .bind(&a.device_id)
        .bind(&a.server_id)
        .bind(&a.server_name)
        .bind(a.environment.as_ref().map(enum_str))
        .bind(crate::audit::canonical_json(&a.details))
        .bind(&a.hash)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        sqlx::query("UPDATE audit_head SET seq = $1, hash = $2")
            .bind(a.seq as i64)
            .bind(&a.hash)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn audit_query(&mut self, f: &AuditFilter) -> StoreResult<Vec<AuditRecord>> {
        let order = if f.ascending { "ASC" } else { "DESC" };
        let sql = format!(
            "SELECT {AUDIT_COLS} FROM audit WHERE {AUDIT_WHERE} \
             ORDER BY seq {order} LIMIT $10 OFFSET $11"
        );
        let rows = bind_audit_filter(sqlx::query(sqlx::AssertSqlSafe(sql)), f)
            .bind(f.limit)
            .bind(f.offset.max(0))
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(audit_from).collect()
    }
    async fn audit_count(&mut self, f: &AuditFilter) -> StoreResult<u64> {
        let sql = format!("SELECT COUNT(*) FROM audit WHERE {AUDIT_WHERE}");
        let row = bind_audit_filter(sqlx::query(sqlx::AssertSqlSafe(sql)), f)
            .fetch_one(&mut *self.tx)
            .await
            .map_err(e)?;
        let n: i64 = row.try_get(0).map_err(e)?;
        Ok(u64::try_from(n).unwrap_or(0))
    }
    async fn audit_after(&mut self, after: i64, limit: i64) -> StoreResult<Vec<AuditRecord>> {
        let sql = format!("SELECT {AUDIT_COLS} FROM audit WHERE seq > $1 ORDER BY seq LIMIT $2");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(after)
            .bind(limit)
            .fetch_all(&mut *self.tx)
            .await
            .map_err(e)?;
        rows.iter().map(audit_from).collect()
    }

    async fn siem_cursor_lock(&mut self) -> StoreResult<Option<i64>> {
        sqlx::query_scalar("SELECT seq FROM siem_cursor FOR UPDATE SKIP LOCKED")
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)
    }
    async fn siem_cursor_set(&mut self, seq: i64) -> StoreResult<()> {
        sqlx::query("UPDATE siem_cursor SET seq = $1")
            .bind(seq)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }

    async fn presence_replace(
        &mut self,
        _member_id: &str,
        device_id: &str,
        rows: &[PresenceRow],
    ) -> StoreResult<()> {
        sqlx::query("DELETE FROM presence WHERE device_id = $1")
            .bind(device_id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        for p in rows {
            sqlx::query(
                "INSERT INTO presence (member_id, device_id, server_id, os_user, since, \
                 last_heartbeat_at) VALUES ($1,$2,$3,$4,$5,$6) \
                 ON CONFLICT (device_id, server_id, os_user) DO NOTHING",
            )
            .bind(&p.member_id)
            .bind(&p.device_id)
            .bind(&p.server_id)
            .bind(&p.os_user)
            .bind(p.since)
            .bind(p.last_heartbeat_at)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        }
        Ok(())
    }
    async fn presence_since(&mut self, heartbeat_after: i64) -> StoreResult<Vec<PresenceRow>> {
        let rows = sqlx::query(
            "SELECT * FROM presence WHERE last_heartbeat_at > $1 ORDER BY since, device_id",
        )
        .bind(heartbeat_after)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(e)?;
        rows.iter()
            .map(|r| {
                Ok(PresenceRow {
                    member_id: r.try_get("member_id").map_err(e)?,
                    device_id: r.try_get("device_id").map_err(e)?,
                    server_id: r.try_get("server_id").map_err(e)?,
                    os_user: r.try_get("os_user").map_err(e)?,
                    since: r.try_get("since").map_err(e)?,
                    last_heartbeat_at: r.try_get("last_heartbeat_at").map_err(e)?,
                })
            })
            .collect()
    }

    async fn record_put(
        &mut self,
        kind: &str,
        id: &str,
        data: &str,
        sort_at: i64,
    ) -> StoreResult<()> {
        sqlx::query(
            "INSERT INTO records (kind, id, data, sort_at) VALUES ($1,$2,$3,$4) \
             ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, sort_at = EXCLUDED.sort_at",
        )
        .bind(kind)
        .bind(id)
        .bind(data)
        .bind(sort_at)
        .execute(&mut *self.tx)
        .await
        .map_err(e)?;
        Ok(())
    }
    async fn record_get(&mut self, kind: &str, id: &str) -> StoreResult<Option<String>> {
        sqlx::query_scalar("SELECT data FROM records WHERE kind = $1 AND id = $2 FOR UPDATE")
            .bind(kind)
            .bind(id)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(e)
    }
    async fn records(&mut self, kind: &str, limit: i64) -> StoreResult<Vec<String>> {
        sqlx::query_scalar(
            "SELECT data FROM records WHERE kind = $1 ORDER BY sort_at DESC, id DESC LIMIT $2",
        )
        .bind(kind)
        .bind(limit)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(e)
    }
    async fn record_delete(&mut self, kind: &str, id: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM records WHERE kind = $1 AND id = $2")
            .bind(kind)
            .bind(id)
            .execute(&mut *self.tx)
            .await
            .map_err(e)?;
        Ok(())
    }
    async fn worker_lock(&mut self, name: &str) -> StoreResult<bool> {
        sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(name)
            .fetch_one(&mut *self.tx)
            .await
            .map_err(e)
    }
    async fn purge_expired(&mut self, now: i64) -> StoreResult<()> {
        // Same retention as the in-memory store (store/mem.rs).
        for sql in [
            "DELETE FROM logins WHERE expires_at + 3600 <= $1",
            "DELETE FROM oidc_states WHERE expires_at <= $1",
            "DELETE FROM cert_nonces WHERE expires_at <= $1",
            "DELETE FROM enroll_tokens WHERE expires_at + 86400 <= $1",
            "DELETE FROM sessions WHERE expires_at + 86400 <= $1",
            "DELETE FROM presence WHERE last_heartbeat_at + 3600 <= $1",
            "DELETE FROM throttle WHERE locked_until <= $1 AND last_failure_at + 86400 <= $1",
        ] {
            sqlx::query(sql)
                .bind(now)
                .execute(&mut *self.tx)
                .await
                .map_err(e)?;
        }
        Ok(())
    }
}

/// The filters of an audit listing, binds `$1`–`$9` (`bind_audit_filter`).
const AUDIT_WHERE: &str = "($1::text IS NULL OR member_id = $1) \
     AND ($2::text IS NULL OR server_id = $2) AND ($3::text IS NULL OR kind = $3) \
     AND ($4::text IS NULL OR starts_with(kind, $4)) \
     AND ($5::text IS NULL OR source = $5) AND ($6::text IS NULL OR environment = $6) \
     AND ($7::bigint IS NULL OR at >= $7) AND ($8::bigint IS NULL OR at <= $8) \
     AND ($9::bigint IS NULL OR seq < $9)";

type PgQuery<'q> = sqlx::query::Query<'q, Postgres, sqlx::postgres::PgArguments>;

/// Binds `$1`–`$9` of [`AUDIT_WHERE`]: the listing and its count share them.
fn bind_audit_filter<'q>(query: PgQuery<'q>, f: &AuditFilter) -> PgQuery<'q> {
    // `kind` is exact, or a prefix when it ends with `*` (`certificate.*`).
    let (kind, prefix) = match f.kind.as_deref() {
        Some(k) => match k.strip_suffix('*') {
            Some(p) => (None, Some(p)),
            None => (Some(k), None),
        },
        None => (None, None),
    };
    query
        .bind(f.member_id.as_deref())
        .bind(f.server_id.as_deref())
        .bind(kind)
        .bind(prefix)
        .bind(f.source.as_deref())
        .bind(f.environment.as_ref().map(enum_str))
        .bind(f.from)
        .bind(f.to)
        .bind(f.before_seq)
}
