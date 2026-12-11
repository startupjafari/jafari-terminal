//! State of the team mode (docs/teams/ARCHITECTURE.md §0): the space this
//! installation is signed in to, what it trusts, the cached catalog of team
//! servers and the outbox of client events not yet delivered.
//!
//! Team servers are **not** profiles: they come from the Team Server, are
//! read-only here and live in their own table, so nothing of the team can
//! leak into the personal `ssh_profiles` and signing out is one
//! [`Storage::team_wipe`] (threat T18). No secrets are kept here (ADR-0006):
//! the device key, the session token and the certificate are in the OS
//! keychain (`jafari_security::TeamSecrets`).

use rusqlite::{OptionalExtension, Row, params};

use crate::util::now_ms;
use crate::{Storage, StorageError, StorageResult};

/// Prefix of the profile id a session of a team server carries
/// (`team:<server id>:<os user>`), so tabs, workspaces and per-server stores
/// can refer to it without a row in `ssh_profiles`.
pub const TEAM_PROFILE_PREFIX: &str = "team:";

/// `team:<server id>:<os user>`.
pub fn team_profile_id(server_id: &str, os_user: &str) -> String {
    format!("{TEAM_PROFILE_PREFIX}{server_id}:{os_user}")
}

/// Splits [`team_profile_id`] back into (server id, OS user).
pub fn parse_team_profile_id(profile_id: &str) -> Option<(&str, &str)> {
    profile_id
        .strip_prefix(TEAM_PROFILE_PREFIX)?
        .rsplit_once(':')
        .filter(|(server, user)| !server.is_empty() && !user.is_empty())
}

/// The space and who we are in it. One row at most.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TeamSpace {
    pub server_url: String,
    pub space_id: String,
    /// Short name used in key ids.
    pub space: String,
    pub space_name: String,
    /// `false`: the session ended (expired, revoked) — sign in again.
    pub signed_in: bool,
    pub member_id: String,
    pub member_login: String,
    pub member_email: String,
    pub member_name: String,
    /// `owner`, `admin`, `member`, `auditor`.
    pub member_role: String,
    /// Not secret: names the session in device proofs.
    pub session_id: String,
    /// Unix seconds.
    pub session_expires_at: i64,
    pub device_id: String,
    pub device_name: String,
    /// `pending`, `active`, `disabled`; empty before registration.
    pub device_status: String,
    pub device_fingerprint: String,
    pub personal_servers_allowed: bool,
    /// JSON description of the current certificate (serial, principals,
    /// validity) — no key material; the certificate itself is in the keychain.
    pub certificate: Option<String>,
    /// Unix seconds of the last successful catalog/trust sync.
    pub last_sync_at: Option<i64>,
    /// JSON `{code, message}` of the last failure talking to the Team Server.
    pub last_error: Option<String>,
}

/// What the client trusts in the space.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TeamTrust {
    /// OpenSSH public key lines of the host CAs.
    pub host_cas: Vec<String>,
    pub user_cas: Vec<String>,
    pub krl_version: u64,
}

/// A server of the team catalog, as cached from the Team Server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamServerRecord {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    /// `production`, `staging`, `development`, `testing`.
    pub environment: String,
    pub group: Option<String>,
    /// OS users the member may log in as.
    pub os_users: Vec<String>,
    pub notes: String,
    /// Teams phase 3: the access mode and the member's gateway route as
    /// JSON (owned by `jafari-core`); empty for a direct-only server.
    pub gateway: String,
}

/// A client event waiting to be delivered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TeamOutboxItem {
    pub seq: i64,
    /// The event as JSON (`jafari_team_proto::ClientEvent`).
    pub payload: String,
    pub attempts: u32,
    pub created_at: i64,
}

/// Events kept while the Team Server is unreachable; older ones are dropped.
pub const OUTBOX_LIMIT: usize = 5000;

fn json_list(field: &'static str, raw: &str) -> rusqlite::Result<Vec<String>> {
    serde_json::from_str(raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            format!("{field}: {e}").into(),
        )
    })
}

fn list_json(items: &[String]) -> StorageResult<String> {
    serde_json::to_string(items).map_err(|e| StorageError::Corrupt(e.to_string()))
}

fn space_from_row(r: &Row<'_>) -> rusqlite::Result<TeamSpace> {
    Ok(TeamSpace {
        server_url: r.get("server_url")?,
        space_id: r.get("space_id")?,
        space: r.get("space")?,
        space_name: r.get("space_name")?,
        signed_in: r.get("signed_in")?,
        member_id: r.get("member_id")?,
        member_login: r.get("member_login")?,
        member_email: r.get("member_email")?,
        member_name: r.get("member_name")?,
        member_role: r.get("member_role")?,
        session_id: r.get("session_id")?,
        session_expires_at: r.get("session_expires_at")?,
        device_id: r.get("device_id")?,
        device_name: r.get("device_name")?,
        device_status: r.get("device_status")?,
        device_fingerprint: r.get("device_fingerprint")?,
        personal_servers_allowed: r.get("personal_servers_allowed")?,
        certificate: r.get("certificate")?,
        last_sync_at: r.get("last_sync_at")?,
        last_error: r.get("last_error")?,
    })
}

fn server_from_row(r: &Row<'_>) -> rusqlite::Result<TeamServerRecord> {
    Ok(TeamServerRecord {
        id: r.get("id")?,
        name: r.get("name")?,
        host: r.get("host")?,
        port: r.get("port")?,
        environment: r.get("environment")?,
        group: r.get("group_name")?,
        os_users: json_list("os_users", &r.get::<_, String>("os_users")?)?,
        notes: r.get("notes")?,
        gateway: r.get("gateway")?,
    })
}

impl Storage {
    /// The space this installation is signed in to, if any.
    pub fn team_space(&self) -> StorageResult<Option<TeamSpace>> {
        Ok(self
            .conn()
            .query_row("SELECT * FROM team_space WHERE id = 1", [], space_from_row)
            .optional()?)
    }

    /// Creates or replaces the space row.
    pub fn team_space_put(&self, s: &TeamSpace) -> StorageResult<()> {
        self.conn().execute(
            "INSERT INTO team_space (id, server_url, space_id, space, space_name, signed_in,
                member_id, member_login, member_email, member_name, member_role,
                session_id, session_expires_at, device_id, device_name, device_status,
                device_fingerprint, personal_servers_allowed, certificate, last_sync_at,
                last_error, updated_at)
             VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                ?17, ?18, ?19, ?20, ?21)
             ON CONFLICT(id) DO UPDATE SET
                server_url = excluded.server_url, space_id = excluded.space_id,
                space = excluded.space, space_name = excluded.space_name,
                signed_in = excluded.signed_in, member_id = excluded.member_id,
                member_login = excluded.member_login, member_email = excluded.member_email,
                member_name = excluded.member_name, member_role = excluded.member_role,
                session_id = excluded.session_id,
                session_expires_at = excluded.session_expires_at,
                device_id = excluded.device_id, device_name = excluded.device_name,
                device_status = excluded.device_status,
                device_fingerprint = excluded.device_fingerprint,
                personal_servers_allowed = excluded.personal_servers_allowed,
                certificate = excluded.certificate, last_sync_at = excluded.last_sync_at,
                last_error = excluded.last_error, updated_at = excluded.updated_at",
            params![
                s.server_url,
                s.space_id,
                s.space,
                s.space_name,
                s.signed_in,
                s.member_id,
                s.member_login,
                s.member_email,
                s.member_name,
                s.member_role,
                s.session_id,
                s.session_expires_at,
                s.device_id,
                s.device_name,
                s.device_status,
                s.device_fingerprint,
                s.personal_servers_allowed,
                s.certificate,
                s.last_sync_at,
                s.last_error,
                now_ms(),
            ],
        )?;
        Ok(())
    }

    pub fn team_trust(&self) -> StorageResult<Option<TeamTrust>> {
        Ok(self
            .conn()
            .query_row("SELECT * FROM team_trust WHERE id = 1", [], |r| {
                Ok(TeamTrust {
                    host_cas: json_list("host_cas", &r.get::<_, String>("host_cas")?)?,
                    user_cas: json_list("user_cas", &r.get::<_, String>("user_cas")?)?,
                    krl_version: u64::try_from(r.get::<_, i64>("krl_version")?).unwrap_or(0),
                })
            })
            .optional()?)
    }

    pub fn team_trust_put(&self, t: &TeamTrust) -> StorageResult<()> {
        self.conn().execute(
            "INSERT INTO team_trust (id, host_cas, user_cas, krl_version, updated_at)
             VALUES (1, ?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET host_cas = excluded.host_cas,
                user_cas = excluded.user_cas, krl_version = excluded.krl_version,
                updated_at = excluded.updated_at",
            params![
                list_json(&t.host_cas)?,
                list_json(&t.user_cas)?,
                i64::try_from(t.krl_version).unwrap_or(i64::MAX),
                now_ms(),
            ],
        )?;
        Ok(())
    }

    /// The cached catalog, in the Team Server's order.
    pub fn team_servers(&self) -> StorageResult<Vec<TeamServerRecord>> {
        let conn = self.conn();
        let mut st = conn.prepare_cached("SELECT * FROM team_servers ORDER BY position")?;
        let rows = st.query_map([], server_from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn team_server(&self, id: &str) -> StorageResult<TeamServerRecord> {
        self.conn()
            .query_row(
                "SELECT * FROM team_servers WHERE id = ?1",
                [id],
                server_from_row,
            )
            .optional()?
            .ok_or_else(|| StorageError::NotFound {
                entity: "team server",
                id: id.to_owned(),
            })
    }

    /// Replaces the whole cached catalog (one transaction): a server the
    /// member lost access to disappears with the next sync.
    pub fn team_servers_replace(&self, servers: &[TeamServerRecord]) -> StorageResult<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM team_servers", [])?;
        {
            let mut st = tx.prepare(
                "INSERT INTO team_servers (id, position, name, host, port, environment,
                    group_name, os_users, notes, gateway)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )?;
            for (i, s) in servers.iter().enumerate() {
                st.execute(params![
                    s.id,
                    i64::try_from(i).unwrap_or(i64::MAX),
                    s.name,
                    s.host,
                    s.port,
                    s.environment,
                    s.group,
                    list_json(&s.os_users)?,
                    s.notes,
                    s.gateway,
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Queues a client event; beyond [`OUTBOX_LIMIT`] the oldest are dropped.
    pub fn team_outbox_push(&self, payload: &str) -> StorageResult<i64> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO team_outbox (payload, created_at) VALUES (?1, ?2)",
            params![payload, now_ms()],
        )?;
        let seq = conn.last_insert_rowid();
        conn.execute(
            "DELETE FROM team_outbox WHERE seq <= ?1",
            [seq - i64::try_from(OUTBOX_LIMIT).unwrap_or(i64::MAX)],
        )?;
        Ok(seq)
    }

    /// The oldest `limit` queued events.
    pub fn team_outbox_peek(&self, limit: usize) -> StorageResult<Vec<TeamOutboxItem>> {
        let conn = self.conn();
        let mut st = conn.prepare_cached("SELECT * FROM team_outbox ORDER BY seq LIMIT ?1")?;
        let rows = st.query_map([i64::try_from(limit).unwrap_or(i64::MAX)], |r| {
            Ok(TeamOutboxItem {
                seq: r.get("seq")?,
                payload: r.get("payload")?,
                attempts: r.get("attempts")?,
                created_at: r.get("created_at")?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Delivered: removes everything up to and including `seq`.
    pub fn team_outbox_delete_through(&self, seq: i64) -> StorageResult<()> {
        self.conn()
            .execute("DELETE FROM team_outbox WHERE seq <= ?1", [seq])?;
        Ok(())
    }

    /// A delivery failed: counts the attempt for everything up to `seq`.
    pub fn team_outbox_failed_through(&self, seq: i64) -> StorageResult<()> {
        self.conn().execute(
            "UPDATE team_outbox SET attempts = attempts + 1 WHERE seq <= ?1",
            [seq],
        )?;
        Ok(())
    }

    pub fn team_outbox_len(&self) -> StorageResult<usize> {
        let n: i64 = self
            .conn()
            .query_row("SELECT COUNT(*) FROM team_outbox", [], |r| r.get(0))?;
        Ok(usize::try_from(n).unwrap_or(0))
    }

    /// Sign-out: the space, its trust, the cached catalog and the outbox go
    /// (one transaction). Nothing personal is touched.
    pub fn team_wipe(&self) -> StorageResult<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        tx.execute_batch(
            "DELETE FROM team_outbox;
             DELETE FROM team_servers;
             DELETE FROM team_trust;
             DELETE FROM team_space;
             DELETE FROM sqlite_sequence WHERE name = 'team_outbox';",
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AuthMethod, SshProfileInput};

    fn space() -> TeamSpace {
        TeamSpace {
            server_url: "https://team.acme.internal".into(),
            space_id: "sp-1".into(),
            space: "acme".into(),
            space_name: "Acme Corp".into(),
            signed_in: true,
            member_id: "m-1".into(),
            member_login: "alice".into(),
            member_email: "alice@acme.test".into(),
            member_name: "Alice".into(),
            member_role: "member".into(),
            session_id: "sess-1".into(),
            session_expires_at: 1_900_000_000,
            device_id: "dev-1".into(),
            device_name: "laptop-1".into(),
            device_status: "active".into(),
            device_fingerprint: "SHA256:abc".into(),
            personal_servers_allowed: false,
            certificate: Some(r#"{"serial":7}"#.into()),
            last_sync_at: Some(1_800_000_000),
            last_error: None,
        }
    }

    fn server(id: &str, name: &str) -> TeamServerRecord {
        TeamServerRecord {
            id: id.into(),
            name: name.into(),
            host: format!("{name}.acme.internal"),
            port: 22,
            environment: "production".into(),
            group: Some("Billing".into()),
            os_users: vec!["deploy".into(), "root".into()],
            notes: "заметка".into(),
            gateway: String::new(),
        }
    }

    #[test]
    fn profile_ids_of_team_servers() {
        let id = team_profile_id("srv-1", "deploy");
        assert_eq!(id, "team:srv-1:deploy");
        assert_eq!(parse_team_profile_id(&id), Some(("srv-1", "deploy")));
        // Server ids are opaque and may hold a colon; OS users cannot.
        assert_eq!(
            parse_team_profile_id("team:a:b:deploy"),
            Some(("a:b", "deploy"))
        );
        assert_eq!(parse_team_profile_id("team:srv-1"), None);
        assert_eq!(parse_team_profile_id("team::deploy"), None);
        assert_eq!(
            parse_team_profile_id("3f2c0c5e-0000-4000-8000-000000000001"),
            None
        );
    }

    #[test]
    fn space_trust_and_catalog_round_trip() {
        let s = Storage::open_in_memory().unwrap();
        assert!(s.team_space().unwrap().is_none());
        assert!(s.team_trust().unwrap().is_none());
        assert!(s.team_servers().unwrap().is_empty());

        s.team_space_put(&space()).unwrap();
        assert_eq!(s.team_space().unwrap().unwrap(), space());
        let mut changed = space();
        changed.signed_in = false;
        changed.certificate = None;
        changed.last_error = Some(r#"{"code":"team.signed_out"}"#.into());
        s.team_space_put(&changed).unwrap();
        assert_eq!(
            s.team_space().unwrap().unwrap(),
            changed,
            "one row, replaced"
        );

        let trust = TeamTrust {
            host_cas: vec![
                "ssh-ed25519 AAAA host".into(),
                "ssh-ed25519 BBBB next".into(),
            ],
            user_cas: vec!["ssh-ed25519 CCCC user".into()],
            krl_version: 42,
        };
        s.team_trust_put(&trust).unwrap();
        assert_eq!(s.team_trust().unwrap().unwrap(), trust);

        s.team_servers_replace(&[server("b", "web"), server("a", "db")])
            .unwrap();
        let names: Vec<_> = s
            .team_servers()
            .unwrap()
            .into_iter()
            .map(|x| x.name)
            .collect();
        assert_eq!(names, ["web", "db"], "the Team Server's order is kept");
        assert_eq!(s.team_server("a").unwrap(), server("a", "db"));
        assert!(matches!(
            s.team_server("zzz"),
            Err(StorageError::NotFound { .. })
        ));
        // A sync replaces: a server the member lost access to is gone.
        s.team_servers_replace(&[server("a", "db")]).unwrap();
        assert_eq!(s.team_servers().unwrap().len(), 1);
    }

    #[test]
    fn outbox_is_a_bounded_queue() {
        let s = Storage::open_in_memory().unwrap();
        for n in 0..5 {
            s.team_outbox_push(&format!("{{\"n\":{n}}}")).unwrap();
        }
        let first = s.team_outbox_peek(3).unwrap();
        assert_eq!(first.len(), 3);
        assert_eq!(first[0].payload, "{\"n\":0}");
        assert_eq!(first[0].attempts, 0);
        s.team_outbox_failed_through(first[2].seq).unwrap();
        assert_eq!(s.team_outbox_peek(1).unwrap()[0].attempts, 1);
        s.team_outbox_delete_through(first[2].seq).unwrap();
        let rest = s.team_outbox_peek(10).unwrap();
        assert_eq!(rest.len(), 2);
        assert_eq!(rest[0].payload, "{\"n\":3}");
        assert_eq!(rest[0].attempts, 0);
        assert_eq!(s.team_outbox_len().unwrap(), 2);

        // Oldest events are dropped beyond the limit.
        {
            let conn = s.conn();
            conn.execute("DELETE FROM team_outbox", []).unwrap();
        }
        for n in 0..OUTBOX_LIMIT + 7 {
            s.team_outbox_push(&n.to_string()).unwrap();
        }
        assert_eq!(s.team_outbox_len().unwrap(), OUTBOX_LIMIT);
        assert_eq!(s.team_outbox_peek(1).unwrap()[0].payload, "7");
    }

    #[test]
    fn wipe_removes_the_team_and_only_the_team() {
        let s = Storage::open_in_memory().unwrap();
        let personal = s
            .create_profile(SshProfileInput::new("Home", "home.example.com", "me"))
            .unwrap();
        let groups = s.list_groups().unwrap().len();
        s.team_space_put(&space()).unwrap();
        s.team_trust_put(&TeamTrust::default()).unwrap();
        s.team_servers_replace(&[server("a", "db")]).unwrap();
        s.team_outbox_push("{}").unwrap();

        s.team_wipe().unwrap();
        assert!(s.team_space().unwrap().is_none());
        assert!(s.team_trust().unwrap().is_none());
        assert!(s.team_servers().unwrap().is_empty());
        assert_eq!(s.team_outbox_len().unwrap(), 0);
        assert_eq!(s.list_profiles().unwrap(), vec![personal]);
        assert_eq!(s.list_groups().unwrap().len(), groups);
        s.team_wipe().unwrap();
    }

    /// Team servers never become personal profiles: neither by the API nor
    /// by the schema.
    #[test]
    fn a_personal_profile_cannot_use_a_team_certificate() {
        let s = Storage::open_in_memory().unwrap();
        let mut input = SshProfileInput::new("Sneaky", "prod.acme.internal", "deploy");
        input.auth_method = AuthMethod::TeamCertificate;
        let err = s.create_profile(input.clone()).unwrap_err();
        assert!(
            matches!(
                err,
                StorageError::Invalid {
                    field: "authMethod",
                    ..
                }
            ),
            "{err:?}"
        );
        let p = s
            .create_profile(SshProfileInput::new("Ok", "ok.example.com", "me"))
            .unwrap();
        assert!(s.update_profile(&p.id, input).is_err());
        assert!(
            s.conn()
                .execute(
                    "UPDATE ssh_profiles SET auth_method = 'team_certificate' WHERE id = ?1",
                    [&p.id]
                )
                .is_err(),
            "the schema refuses it too"
        );
        assert!(s.team_servers().unwrap().is_empty());
        assert_eq!(s.list_profiles().unwrap().len(), 1);
    }

    /// Upgrade from the schema shipped before Teams (v6) on a file with
    /// data: everything personal survives, the team tables appear empty.
    #[test]
    fn v7_upgrade_keeps_personal_data_and_adds_empty_team_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("jafari-terminal.sqlite");
        {
            let mut conn = rusqlite::Connection::open(&path).unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            crate::migrations::apply_up_to(&mut conn, 6).unwrap();
            conn.execute_batch(
                "INSERT INTO ssh_profiles (id, name, host, port, username, auth_method, key_path,
                   keepalive_secs, keepalive_max, connect_timeout_secs, auto_reconnect, term_type,
                   notes, created_at, updated_at, environment)
                   VALUES ('p1', 'Web', 'w.example.com', 22, 'u', 'agent', '', 30, 3, 15, 1,
                           'xterm-256color', '', 0, 0, 'production');
                 INSERT INTO known_hosts (id, host, port, algorithm, public_key, fingerprint,
                   source, added_at)
                   VALUES ('k1', 'w.example.com', 22, 'ssh-ed25519', 'ssh-ed25519 AAAA',
                           'SHA256:x', 'user', 0);
                 INSERT INTO snippets (id, name, command, created_at, updated_at)
                   VALUES ('s1', 'uptime', 'uptime', 0, 0);",
            )
            .unwrap();
        }
        let (s, report) = Storage::open(&path).unwrap();
        assert_eq!(report.schema_version_before, 6);
        assert!(report.schema_version >= 7);
        assert!(report.backup.is_some(), "backed up before migrating");
        assert_eq!(
            s.get_profile("p1").unwrap().environment,
            crate::Environment::Production
        );
        assert_eq!(s.list_known_hosts().unwrap().len(), 1);
        assert_eq!(s.list_snippets().unwrap().len(), 1);
        assert!(s.team_space().unwrap().is_none());
        assert!(s.team_trust().unwrap().is_none());
        assert!(s.team_servers().unwrap().is_empty());
        assert_eq!(s.team_outbox_len().unwrap(), 0);
        // And the new tables work on the upgraded file.
        s.team_space_put(&space()).unwrap();
        s.team_outbox_push("{}").unwrap();
        assert_eq!(s.team_space().unwrap().unwrap().member_login, "alice");
    }

    #[test]
    fn a_fresh_database_has_the_team_tables() {
        let dir = tempfile::tempdir().unwrap();
        let (s, report) = Storage::open(&dir.path().join("new.sqlite")).unwrap();
        assert_eq!(report.schema_version_before, 0);
        assert!(report.backup.is_none());
        let tables: Vec<String> = {
            let conn = s.conn();
            let mut st = conn
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'team_%' ORDER BY name")
                .unwrap();
            st.query_map([], |r| r.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(
            tables,
            ["team_outbox", "team_servers", "team_space", "team_trust"]
        );
    }
}
