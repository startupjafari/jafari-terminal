//! SSH connection profiles (spec §2 item 1). Secrets are not stored here.

use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::util::{clean_name, new_id, now_ms};
use crate::{Storage, StorageError, StorageResult};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum AuthMethod {
    Password,
    /// Private key file (passphrase asked when needed, never stored by default).
    Key,
    /// ssh-agent (OpenSSH agent / Pageant via named pipe on Windows).
    Agent,
    /// Short-lived certificate of a team space on the device key. Only
    /// servers of the team catalog use it ([`crate::team`]); a personal
    /// profile can never be saved with it.
    TeamCertificate,
}

impl AuthMethod {
    fn as_str(self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::Key => "key",
            Self::Agent => "agent",
            Self::TeamCertificate => "team_certificate",
        }
    }

    fn parse(s: &str) -> rusqlite::Result<Self> {
        match s {
            "password" => Ok(Self::Password),
            "key" => Ok(Self::Key),
            "agent" => Ok(Self::Agent),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("unknown auth method {other}").into(),
            )),
        }
    }
}

/// The server's environment (ТЗ §3, §26): shown on its tab, and every
/// action on a `production` server asks for confirmation. Its own dimension,
/// never derived from the group (a production server may sit in «Databases»).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Environment {
    #[default]
    None,
    Production,
    Staging,
    Development,
    Test,
}

impl Environment {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Production => "production",
            Self::Staging => "staging",
            Self::Development => "development",
            Self::Test => "test",
        }
    }

    fn parse(s: &str) -> rusqlite::Result<Self> {
        match s {
            "none" => Ok(Self::None),
            "production" => Ok(Self::Production),
            "staging" => Ok(Self::Staging),
            "development" => Ok(Self::Development),
            "test" => Ok(Self::Test),
            other => Err(rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                format!("unknown environment {other}").into(),
            )),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SshProfile {
    pub id: String,
    pub name: String,
    pub group_id: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    pub key_path: String,
    /// A password for this profile is in the keychain/vault.
    pub password_saved: bool,
    pub jump_profile_id: Option<String>,
    /// Seconds between keep-alives; 0 disables them.
    pub keepalive_secs: u32,
    /// Unanswered keep-alives before the connection is declared dead.
    pub keepalive_max: u32,
    pub connect_timeout_secs: u32,
    /// Reconnect automatically when the connection drops.
    pub auto_reconnect: bool,
    pub term_type: String,
    pub notes: String,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
    #[ts(type = "number | null")]
    pub last_connected_at: Option<i64>,
    /// Shown first and offered in the "new tab" menu.
    pub favorite: bool,
    pub environment: Environment,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SshProfileInput {
    pub name: String,
    pub group_id: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: AuthMethod,
    #[serde(default)]
    pub key_path: String,
    pub jump_profile_id: Option<String>,
    pub keepalive_secs: u32,
    pub keepalive_max: u32,
    pub connect_timeout_secs: u32,
    pub auto_reconnect: bool,
    pub term_type: String,
    #[serde(default)]
    pub notes: String,
    /// Absent in calls from older clients (CLI 0.1): no environment.
    #[serde(default)]
    pub environment: Environment,
}

impl SshProfileInput {
    /// Sensible defaults for a new profile.
    pub fn new(name: &str, host: &str, username: &str) -> Self {
        Self {
            name: name.into(),
            group_id: None,
            host: host.into(),
            port: 22,
            username: username.into(),
            auth_method: AuthMethod::Password,
            key_path: String::new(),
            jump_profile_id: None,
            keepalive_secs: 30,
            keepalive_max: 3,
            connect_timeout_secs: 15,
            auto_reconnect: true,
            term_type: "xterm-256color".into(),
            notes: String::new(),
            environment: Environment::None,
        }
    }
}

/// Hostname, IPv4 or IPv6 (optionally in brackets). Rejects anything that
/// could be read as an option or contains whitespace/control characters.
pub fn validate_host(host: &str) -> Result<String, StorageError> {
    let h = host.trim();
    let bare = h
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(h);
    if bare.is_empty() || bare.len() > 253 {
        return Err(StorageError::invalid("host", "must be 1..=253 characters"));
    }
    if bare.starts_with('-') {
        return Err(StorageError::invalid("host", "must not start with '-'"));
    }
    if bare.parse::<std::net::IpAddr>().is_ok() {
        return Ok(bare.to_owned());
    }
    let ok = bare.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    });
    if !ok {
        return Err(StorageError::invalid(
            "host",
            "not a valid host name or IP address",
        ));
    }
    Ok(bare.to_ascii_lowercase())
}

impl SshProfileInput {
    fn validate(mut self, id: Option<&str>) -> StorageResult<Self> {
        self.name = clean_name("name", &self.name, 100)?;
        self.host = validate_host(&self.host)?;
        if self.port == 0 {
            return Err(StorageError::invalid("port", "must be 1..=65535"));
        }
        let user = self.username.trim();
        if user.is_empty()
            || user.len() > 64
            || user.starts_with('-')
            || user.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return Err(StorageError::invalid(
                "username",
                "1..=64 characters, no spaces, not starting with '-'",
            ));
        }
        self.username = user.to_owned();
        if self.auth_method == AuthMethod::TeamCertificate {
            return Err(StorageError::invalid(
                "authMethod",
                "team certificates belong to servers of the team catalog, not to personal profiles",
            ));
        }
        self.key_path = self.key_path.trim().to_owned();
        if self.auth_method == AuthMethod::Key {
            if self.key_path.is_empty() {
                return Err(StorageError::invalid(
                    "keyPath",
                    "required for key authentication",
                ));
            }
            if !std::path::Path::new(&self.key_path).is_absolute() {
                return Err(StorageError::invalid("keyPath", "must be an absolute path"));
            }
        }
        if self.key_path.len() > 4096 || self.key_path.chars().any(char::is_control) {
            return Err(StorageError::invalid("keyPath", "invalid path"));
        }
        if self.keepalive_secs > 3600 {
            return Err(StorageError::invalid("keepaliveSecs", "must be 0..=3600"));
        }
        if !(1..=20).contains(&self.keepalive_max) {
            return Err(StorageError::invalid("keepaliveMax", "must be 1..=20"));
        }
        if !(1..=300).contains(&self.connect_timeout_secs) {
            return Err(StorageError::invalid(
                "connectTimeoutSecs",
                "must be 1..=300",
            ));
        }
        if self.term_type.is_empty()
            || self.term_type.len() > 32
            || !self
                .term_type
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._+".contains(c))
        {
            return Err(StorageError::invalid("termType", "e.g. xterm-256color"));
        }
        if self.notes.chars().count() > 2000 {
            return Err(StorageError::invalid("notes", "at most 2000 characters"));
        }
        if id.is_some() && self.jump_profile_id.as_deref() == id {
            return Err(StorageError::invalid(
                "jumpProfileId",
                "a profile cannot jump through itself",
            ));
        }
        Ok(self)
    }
}

fn from_row(r: &Row<'_>) -> rusqlite::Result<SshProfile> {
    let method: String = r.get("auth_method")?;
    Ok(SshProfile {
        id: r.get("id")?,
        name: r.get("name")?,
        group_id: r.get("group_id")?,
        host: r.get("host")?,
        port: r.get("port")?,
        username: r.get("username")?,
        auth_method: AuthMethod::parse(&method)?,
        key_path: r.get("key_path")?,
        password_saved: r.get("password_saved")?,
        jump_profile_id: r.get("jump_profile_id")?,
        keepalive_secs: r.get("keepalive_secs")?,
        keepalive_max: r.get("keepalive_max")?,
        connect_timeout_secs: r.get("connect_timeout_secs")?,
        auto_reconnect: r.get("auto_reconnect")?,
        term_type: r.get("term_type")?,
        notes: r.get("notes")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        last_connected_at: r.get("last_connected_at")?,
        favorite: r.get("favorite")?,
        environment: Environment::parse(&r.get::<_, String>("environment")?)?,
    })
}

fn not_found(id: &str) -> StorageError {
    StorageError::NotFound {
        entity: "profile",
        id: id.to_owned(),
    }
}

impl Storage {
    pub fn list_profiles(&self) -> StorageResult<Vec<SshProfile>> {
        let conn = self.conn();
        let mut st =
            conn.prepare_cached("SELECT * FROM ssh_profiles ORDER BY name COLLATE NOCASE")?;
        let rows = st.query_map([], from_row)?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn get_profile(&self, id: &str) -> StorageResult<SshProfile> {
        self.conn()
            .query_row("SELECT * FROM ssh_profiles WHERE id = ?1", [id], from_row)
            .optional()?
            .ok_or_else(|| not_found(id))
    }

    fn check_refs(&self, input: &SshProfileInput, id: Option<&str>) -> StorageResult<()> {
        if let Some(g) = &input.group_id {
            self.get_group(g)
                .map_err(|_| StorageError::invalid("groupId", "group does not exist"))?;
        }
        if let Some(j) = &input.jump_profile_id {
            let jump = self
                .get_profile(j)
                .map_err(|_| StorageError::invalid("jumpProfileId", "profile does not exist"))?;
            // One hop only: the jump host may not itself use a jump host.
            if jump.jump_profile_id.is_some() {
                return Err(StorageError::invalid(
                    "jumpProfileId",
                    "the jump host must connect directly (one hop)",
                ));
            }
            if let Some(id) = id {
                let used_as_jump: bool = self.conn().query_row(
                    "SELECT EXISTS(SELECT 1 FROM ssh_profiles WHERE jump_profile_id = ?1)",
                    [id],
                    |r| r.get(0),
                )?;
                if used_as_jump {
                    return Err(StorageError::invalid(
                        "jumpProfileId",
                        "this profile is a jump host for others and must connect directly",
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn create_profile(&self, input: SshProfileInput) -> StorageResult<SshProfile> {
        let input = input.validate(None)?;
        self.check_refs(&input, None)?;
        let id = new_id();
        let now = now_ms();
        self.conn().execute(
            "INSERT INTO ssh_profiles (id, name, group_id, host, port, username, auth_method, key_path,
                jump_profile_id, keepalive_secs, keepalive_max, connect_timeout_secs, auto_reconnect,
                term_type, notes, environment, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?17, ?16, ?16)",
            params![
                id,
                input.name,
                input.group_id,
                input.host,
                input.port,
                input.username,
                input.auth_method.as_str(),
                input.key_path,
                input.jump_profile_id,
                input.keepalive_secs,
                input.keepalive_max,
                input.connect_timeout_secs,
                input.auto_reconnect,
                input.term_type,
                input.notes,
                now,
                input.environment.as_str()
            ],
        )?;
        self.get_profile(&id)
    }

    pub fn update_profile(&self, id: &str, input: SshProfileInput) -> StorageResult<SshProfile> {
        let input = input.validate(Some(id))?;
        self.get_profile(id)?;
        self.check_refs(&input, Some(id))?;
        self.conn().execute(
            "UPDATE ssh_profiles SET name = ?2, group_id = ?3, host = ?4, port = ?5, username = ?6,
                auth_method = ?7, key_path = ?8, jump_profile_id = ?9, keepalive_secs = ?10,
                keepalive_max = ?11, connect_timeout_secs = ?12, auto_reconnect = ?13,
                term_type = ?14, notes = ?15, updated_at = ?16, environment = ?17
             WHERE id = ?1",
            params![
                id,
                input.name,
                input.group_id,
                input.host,
                input.port,
                input.username,
                input.auth_method.as_str(),
                input.key_path,
                input.jump_profile_id,
                input.keepalive_secs,
                input.keepalive_max,
                input.connect_timeout_secs,
                input.auto_reconnect,
                input.term_type,
                input.notes,
                now_ms(),
                input.environment.as_str()
            ],
        )?;
        self.get_profile(id)
    }

    pub fn delete_profile(&self, id: &str) -> StorageResult<()> {
        let n = self
            .conn()
            .execute("DELETE FROM ssh_profiles WHERE id = ?1", [id])?;
        if n == 0 {
            return Err(not_found(id));
        }
        Ok(())
    }

    pub fn set_password_saved(&self, id: &str, saved: bool) -> StorageResult<()> {
        let n = self.conn().execute(
            "UPDATE ssh_profiles SET password_saved = ?2 WHERE id = ?1",
            params![id, saved],
        )?;
        if n == 0 {
            return Err(not_found(id));
        }
        Ok(())
    }

    pub fn set_profile_favorite(&self, id: &str, favorite: bool) -> StorageResult<SshProfile> {
        let n = self.conn().execute(
            "UPDATE ssh_profiles SET favorite = ?2 WHERE id = ?1",
            params![id, favorite],
        )?;
        if n == 0 {
            return Err(not_found(id));
        }
        self.get_profile(id)
    }

    pub fn touch_profile_connected(&self, id: &str) -> StorageResult<()> {
        self.conn().execute(
            "UPDATE ssh_profiles SET last_connected_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crud_and_defaults() {
        let s = Storage::open_in_memory().unwrap();
        let mut input = SshProfileInput::new("Web 1", "Web1.Example.com", "deploy");
        input.group_id = Some("00000000-0000-4000-8000-000000000001".into());
        let p = s.create_profile(input.clone()).unwrap();
        assert_eq!(
            p.host, "web1.example.com",
            "host names are case-insensitive"
        );
        assert_eq!(p.port, 22);
        assert!(!p.password_saved);
        assert_eq!(s.list_profiles().unwrap().len(), 1);

        input.port = 2222;
        input.auth_method = AuthMethod::Key;
        input.key_path = if cfg!(windows) {
            "C:\\keys\\id".into()
        } else {
            "/home/u/.ssh/id_ed25519".into()
        };
        let u = s.update_profile(&p.id, input).unwrap();
        assert_eq!(u.port, 2222);
        assert_eq!(u.auth_method, AuthMethod::Key);

        s.set_password_saved(&p.id, true).unwrap();
        assert!(s.set_profile_favorite(&p.id, true).unwrap().favorite);
        assert!(s.get_profile(&p.id).unwrap().password_saved);
        s.delete_profile(&p.id).unwrap();
        assert!(matches!(
            s.get_profile(&p.id),
            Err(StorageError::NotFound { .. })
        ));
    }

    #[test]
    fn deleting_a_group_keeps_its_profiles() {
        let s = Storage::open_in_memory().unwrap();
        let mut input = SshProfileInput::new("db", "10.0.0.5", "root");
        input.group_id = Some("00000000-0000-4000-8000-000000000005".into());
        let p = s.create_profile(input).unwrap();
        s.delete_group("00000000-0000-4000-8000-000000000005")
            .unwrap();
        assert_eq!(s.get_profile(&p.id).unwrap().group_id, None);
    }

    #[test]
    fn validates_hosts_users_and_options() {
        let s = Storage::open_in_memory().unwrap();
        let ok = |h: &str| validate_host(h).is_ok();
        assert!(
            ok("example.com") && ok("10.0.0.1") && ok("::1") && ok("[fe80::1]") && ok("my_host")
        );
        assert!(!ok("-oProxyCommand=x") && !ok("a b") && !ok("") && !ok("a..b") && !ok("x;rm"));
        for bad in [
            SshProfileInput {
                username: "-oX".into(),
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                username: "a b".into(),
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                port: 0,
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                auth_method: AuthMethod::Key,
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                auth_method: AuthMethod::Key,
                key_path: "relative/key".into(),
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                term_type: "xterm;rm".into(),
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                connect_timeout_secs: 0,
                ..SshProfileInput::new("a", "h", "u")
            },
            SshProfileInput {
                group_id: Some("nope".into()),
                ..SshProfileInput::new("a", "h", "u")
            },
        ] {
            assert!(
                matches!(
                    s.create_profile(bad.clone()),
                    Err(StorageError::Invalid { .. })
                ),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn jump_hosts_are_one_hop_and_not_self() {
        let s = Storage::open_in_memory().unwrap();
        let bastion = s
            .create_profile(SshProfileInput::new("bastion", "b.example", "u"))
            .unwrap();
        let mut t = SshProfileInput::new("target", "t.internal", "u");
        t.jump_profile_id = Some(bastion.id.clone());
        let target = s.create_profile(t.clone()).unwrap();

        // target cannot itself be a jump host for a third profile (two hops).
        let mut third = SshProfileInput::new("third", "x.internal", "u");
        third.jump_profile_id = Some(target.id.clone());
        assert!(s.create_profile(third).is_err());
        // bastion cannot start using a jump host while others jump through it.
        let mut b = SshProfileInput::new("bastion", "b.example", "u");
        b.jump_profile_id = Some(target.id.clone());
        assert!(s.update_profile(&bastion.id, b).is_err());
        // self-reference
        t.jump_profile_id = Some(target.id.clone());
        assert!(s.update_profile(&target.id, t).is_err());
        // deleting the bastion clears the reference
        s.delete_profile(&bastion.id).unwrap();
        assert_eq!(s.get_profile(&target.id).unwrap().jump_profile_id, None);
    }
}
