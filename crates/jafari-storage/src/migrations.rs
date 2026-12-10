//! Versioned schema. Each entry is one `user_version`; never edit a shipped
//! migration — append a new one.

use rusqlite::Connection;
use rusqlite_migration::{M, Migrations};

use crate::StorageResult;

const SCHEMA: &[&str] = &[
    // v1 — Phase 1: settings and connection groups.
    r#"
    CREATE TABLE settings (
        key         TEXT PRIMARY KEY NOT NULL,
        value       TEXT NOT NULL,
        updated_at  INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE connection_groups (
        id          TEXT PRIMARY KEY NOT NULL,
        name        TEXT NOT NULL COLLATE NOCASE UNIQUE,
        color       TEXT NOT NULL,
        icon        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sort_order  INTEGER NOT NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    ) STRICT;

    -- Default groups from the specification (§2, item 11). Users may edit or delete them.
    INSERT INTO connection_groups (id, name, color, icon, description, sort_order, created_at, updated_at) VALUES
        ('00000000-0000-4000-8000-000000000001', 'Production',  '#ef4444', 'shield',   'Боевые серверы',            0, 0, 0),
        ('00000000-0000-4000-8000-000000000002', 'Development', '#22d3ee', 'code',     'Серверы разработки',        1, 0, 0),
        ('00000000-0000-4000-8000-000000000003', 'Testing',     '#f59e0b', 'flask',    'Тестовые стенды',           2, 0, 0),
        ('00000000-0000-4000-8000-000000000004', 'Personal',    '#a78bfa', 'user',     'Личные машины',             3, 0, 0),
        ('00000000-0000-4000-8000-000000000005', 'Databases',   '#34d399', 'database', 'Серверы баз данных',        4, 0, 0);
    "#,
    // v2 — Phase 3: SSH profiles and known host keys. No secrets: a profile
    // only records whether a password was saved in the keychain/vault.
    r#"
    CREATE TABLE ssh_profiles (
        id                   TEXT PRIMARY KEY NOT NULL,
        name                 TEXT NOT NULL,
        group_id             TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
        host                 TEXT NOT NULL,
        port                 INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        username             TEXT NOT NULL,
        auth_method          TEXT NOT NULL CHECK (auth_method IN ('password', 'key', 'agent')),
        key_path             TEXT NOT NULL DEFAULT '',
        password_saved       INTEGER NOT NULL DEFAULT 0,
        jump_profile_id      TEXT REFERENCES ssh_profiles(id) ON DELETE SET NULL,
        keepalive_secs       INTEGER NOT NULL,
        keepalive_max        INTEGER NOT NULL,
        connect_timeout_secs INTEGER NOT NULL,
        auto_reconnect       INTEGER NOT NULL,
        term_type            TEXT NOT NULL,
        notes                TEXT NOT NULL DEFAULT '',
        created_at           INTEGER NOT NULL,
        updated_at           INTEGER NOT NULL,
        last_connected_at    INTEGER
    ) STRICT;
    CREATE INDEX ssh_profiles_group ON ssh_profiles(group_id);

    CREATE TABLE known_hosts (
        id           TEXT PRIMARY KEY NOT NULL,
        host         TEXT NOT NULL COLLATE NOCASE,
        port         INTEGER NOT NULL,
        algorithm    TEXT NOT NULL,
        public_key   TEXT NOT NULL,
        fingerprint  TEXT NOT NULL,
        source       TEXT NOT NULL CHECK (source IN ('user', 'imported')),
        comment      TEXT NOT NULL DEFAULT '',
        added_at     INTEGER NOT NULL,
        last_seen_at INTEGER,
        UNIQUE (host, port, algorithm)
    ) STRICT;
    "#,
    // v3 — Phase 4: favourite servers and saved workspaces (tab/pane layouts).
    r#"
    ALTER TABLE ssh_profiles ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE workspaces (
        id             TEXT PRIMARY KEY NOT NULL,
        kind           TEXT NOT NULL CHECK (kind IN ('named', 'autosave')),
        name           TEXT NOT NULL,
        layout         TEXT NOT NULL,
        auto_connect   INTEGER NOT NULL DEFAULT 0,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL,
        last_opened_at INTEGER
    ) STRICT;
    CREATE UNIQUE INDEX workspaces_named ON workspaces(name COLLATE NOCASE) WHERE kind = 'named';
    CREATE UNIQUE INDEX workspaces_autosave ON workspaces(kind) WHERE kind = 'autosave';
    "#,
    // v4 — Phase 6: SSH tunnel profiles (deleted with their SSH profile).
    r#"
    CREATE TABLE tunnels (
        id          TEXT PRIMARY KEY NOT NULL,
        name        TEXT NOT NULL,
        profile_id  TEXT NOT NULL REFERENCES ssh_profiles(id) ON DELETE CASCADE,
        kind        TEXT NOT NULL CHECK (kind IN ('local', 'remote', 'dynamic')),
        bind_host   TEXT NOT NULL,
        bind_port   INTEGER NOT NULL CHECK (bind_port BETWEEN 0 AND 65535),
        target_host TEXT NOT NULL DEFAULT '',
        target_port INTEGER NOT NULL DEFAULT 0 CHECK (target_port BETWEEN 0 AND 65535),
        auto_start  INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX tunnels_profile ON tunnels(profile_id);
    "#,
    // v5 — Phase 7: snippets and connection history (never passwords).
    r#"
    CREATE TABLE snippets (
        id          TEXT PRIMARY KEY NOT NULL,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        command     TEXT NOT NULL,
        category    TEXT NOT NULL DEFAULT '',
        tags        TEXT NOT NULL DEFAULT '[]',
        favorite    INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE connection_history (
        id           TEXT PRIMARY KEY NOT NULL,
        profile_id   TEXT REFERENCES ssh_profiles(id) ON DELETE SET NULL,
        profile_name TEXT NOT NULL,
        host         TEXT NOT NULL,
        port         INTEGER NOT NULL,
        username     TEXT NOT NULL,
        started_at   INTEGER NOT NULL,
        ended_at     INTEGER,
        status       TEXT NOT NULL CHECK (status IN ('connected', 'disconnected', 'failed')),
        error_code   TEXT
    ) STRICT;
    CREATE INDEX history_started ON connection_history(started_at DESC);
    "#,
    // v6 — v0.2 Server Workspace: the server's environment (its tab badge,
    // confirmations on production). ADD COLUMN only: rebuilding the table
    // with foreign_keys=ON would clear group_id/jump links (see
    // docs/architecture/MODERNIZATION_PLAN.md §3.1).
    r#"
    ALTER TABLE ssh_profiles ADD COLUMN environment TEXT NOT NULL DEFAULT 'none'
        CHECK (environment IN ('none', 'production', 'staging', 'development', 'test'));
    "#,
    // v7 — Teams Ф1 (docs/teams/ARCHITECTURE.md §0): the team space this
    // installation is signed in to, what it trusts, the cached catalog of
    // team servers and the outbox of events not yet delivered. New tables
    // only: personal data is not touched, and signing out empties exactly
    // these four (threat T18). No secrets: the device key, the session token
    // and the certificate live in the OS keychain.
    r#"
    CREATE TABLE team_space (
        id                       INTEGER PRIMARY KEY CHECK (id = 1),
        server_url               TEXT NOT NULL,
        space_id                 TEXT NOT NULL,
        space                    TEXT NOT NULL,
        space_name               TEXT NOT NULL,
        signed_in                INTEGER NOT NULL DEFAULT 1,
        member_id                TEXT NOT NULL DEFAULT '',
        member_login             TEXT NOT NULL DEFAULT '',
        member_email             TEXT NOT NULL DEFAULT '',
        member_name              TEXT NOT NULL DEFAULT '',
        member_role              TEXT NOT NULL DEFAULT 'member',
        session_id               TEXT NOT NULL DEFAULT '',
        session_expires_at       INTEGER NOT NULL DEFAULT 0,
        device_id                TEXT NOT NULL DEFAULT '',
        device_name              TEXT NOT NULL DEFAULT '',
        device_status            TEXT NOT NULL DEFAULT '',
        device_fingerprint       TEXT NOT NULL DEFAULT '',
        personal_servers_allowed INTEGER NOT NULL DEFAULT 1,
        certificate              TEXT,
        last_sync_at             INTEGER,
        last_error               TEXT,
        updated_at               INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE team_trust (
        id          INTEGER PRIMARY KEY CHECK (id = 1),
        host_cas    TEXT NOT NULL,
        user_cas    TEXT NOT NULL,
        krl_version INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE team_servers (
        id          TEXT PRIMARY KEY NOT NULL,
        position    INTEGER NOT NULL,
        name        TEXT NOT NULL,
        host        TEXT NOT NULL,
        port        INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        environment TEXT NOT NULL,
        group_name  TEXT,
        os_users    TEXT NOT NULL DEFAULT '[]',
        notes       TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE team_outbox (
        seq        INTEGER PRIMARY KEY AUTOINCREMENT,
        payload    TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        attempts   INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    "#,
    // v8 — Teams Ф3: how a team server is reached through the gateway (the
    // member's route as JSON; empty = direct only).
    r#"
    ALTER TABLE team_servers ADD COLUMN gateway TEXT NOT NULL DEFAULT '';
    "#,
];

fn migrations() -> Migrations<'static> {
    Migrations::new(SCHEMA.iter().map(|sql| M::up(sql)).collect())
}

pub(crate) fn latest_version() -> u32 {
    u32::try_from(SCHEMA.len()).unwrap_or(u32::MAX)
}

pub(crate) fn current_version(conn: &Connection) -> StorageResult<u32> {
    Ok(conn.query_row("PRAGMA user_version", [], |r| r.get(0))?)
}

pub(crate) fn apply(conn: &mut Connection) -> StorageResult<()> {
    let current = current_version(conn)?;
    if current > latest_version() {
        return Err(crate::StorageError::Corrupt(format!(
            "database schema v{current} is newer than this build (v{}); refusing to downgrade",
            latest_version()
        )));
    }
    migrations().to_latest(conn)?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn apply_up_to(conn: &mut Connection, version: usize) -> StorageResult<()> {
    migrations().to_version(conn, version)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_are_valid() {
        migrations().validate().unwrap();
    }

    #[test]
    fn refuses_a_newer_schema() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", latest_version() + 1)
            .unwrap();
        assert!(matches!(
            apply(&mut conn),
            Err(crate::StorageError::Corrupt(_))
        ));
    }
}
