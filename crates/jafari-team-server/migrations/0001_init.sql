-- Jafari Team Server schema, version 1.
-- Times are Unix seconds. Lists and nested objects are JSON text: the server
-- reads them whole and never filters inside them.

CREATE TABLE space (
    singleton               BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    id                      TEXT    NOT NULL,
    slug                    TEXT    NOT NULL,
    name                    TEXT    NOT NULL,
    require_device_approval BOOLEAN NOT NULL,
    personal_servers_allowed BOOLEAN NOT NULL,
    session_ttl_secs        BIGINT  NOT NULL,
    oidc                    TEXT,
    siem                    TEXT,
    next_serial             BIGINT  NOT NULL,
    krl_version             BIGINT  NOT NULL,
    config_version          BIGINT  NOT NULL,
    ca_version              BIGINT  NOT NULL,
    created_at              BIGINT  NOT NULL
);

CREATE TABLE cas (
    id          TEXT PRIMARY KEY,
    kind        TEXT    NOT NULL CHECK (kind IN ('user', 'host')),
    public_key  TEXT    NOT NULL,
    fingerprint TEXT    NOT NULL UNIQUE,
    signer      TEXT    NOT NULL,
    sealed_key  TEXT    NOT NULL,
    created_at  BIGINT  NOT NULL,
    active      BOOLEAN NOT NULL
);

CREATE TABLE members (
    id                   TEXT PRIMARY KEY,
    login                TEXT    NOT NULL UNIQUE,
    email                TEXT    NOT NULL,
    display_name         TEXT    NOT NULL,
    role                 TEXT    NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'auditor')),
    active               BOOLEAN NOT NULL,
    idp_groups           TEXT    NOT NULL,
    created_at           BIGINT  NOT NULL,
    last_seen_at         BIGINT,
    password_hash        TEXT,
    must_change_password BOOLEAN NOT NULL,
    totp_secret_sealed   TEXT,
    totp_confirmed       BOOLEAN NOT NULL,
    totp_last_step       BIGINT  NOT NULL,
    oidc_subject         TEXT UNIQUE
);
CREATE UNIQUE INDEX members_email_key ON members (lower(email));

CREATE TABLE sessions (
    id         TEXT PRIMARY KEY,
    member_id  TEXT   NOT NULL REFERENCES members (id),
    token_hash TEXT   NOT NULL UNIQUE,
    client     TEXT   NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    revoked_at BIGINT
);
CREATE INDEX sessions_member_idx ON sessions (member_id);

CREATE TABLE logins (
    id             TEXT PRIMARY KEY,
    poll_hash      TEXT    NOT NULL UNIQUE,
    user_code      TEXT    NOT NULL,
    client         TEXT    NOT NULL,
    client_version TEXT    NOT NULL,
    status         TEXT    NOT NULL,
    member_id      TEXT,
    created_at     BIGINT  NOT NULL,
    expires_at     BIGINT  NOT NULL,
    consumed       BOOLEAN NOT NULL
);

CREATE TABLE oidc_states (
    state_hash TEXT PRIMARY KEY,
    nonce      TEXT   NOT NULL,
    verifier   TEXT   NOT NULL,
    login_id   TEXT,
    expires_at BIGINT NOT NULL
);

CREATE TABLE throttle (
    key             TEXT PRIMARY KEY,
    failures        BIGINT NOT NULL,
    last_failure_at BIGINT NOT NULL,
    locked_until    BIGINT NOT NULL
);

CREATE TABLE devices (
    id                  TEXT PRIMARY KEY,
    member_id           TEXT   NOT NULL REFERENCES members (id),
    name                TEXT   NOT NULL,
    platform            TEXT   NOT NULL,
    public_key          TEXT   NOT NULL,
    fingerprint         TEXT   NOT NULL UNIQUE,
    status              TEXT   NOT NULL CHECK (status IN ('pending', 'active', 'disabled')),
    created_at          BIGINT NOT NULL,
    last_certificate_at BIGINT,
    UNIQUE (member_id, name)
);

CREATE TABLE cert_nonces (
    nonce_hash TEXT PRIMARY KEY,
    session_id TEXT   NOT NULL,
    expires_at BIGINT NOT NULL
);

CREATE TABLE certificates (
    serial       BIGINT PRIMARY KEY,
    member_id    TEXT   NOT NULL,
    device_id    TEXT   NOT NULL,
    key_id       TEXT   NOT NULL,
    principals   TEXT   NOT NULL,
    valid_after  BIGINT NOT NULL,
    valid_before BIGINT NOT NULL,
    issued_at    BIGINT NOT NULL
);
CREATE INDEX certificates_device_idx ON certificates (device_id);

CREATE TABLE server_groups (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL UNIQUE,
    principal TEXT NOT NULL UNIQUE
);

CREATE TABLE servers (
    id                   TEXT PRIMARY KEY,
    name                 TEXT    NOT NULL UNIQUE,
    host                 TEXT    NOT NULL,
    port                 INTEGER NOT NULL,
    environment          TEXT    NOT NULL,
    group_id             TEXT REFERENCES server_groups (id),
    os_users             TEXT    NOT NULL,
    notes                TEXT    NOT NULL,
    created_at           BIGINT  NOT NULL,
    config_version       BIGINT  NOT NULL,
    agent_token_hash     TEXT UNIQUE,
    host_public_key      TEXT,
    host_certificate     TEXT,
    host_cert_expires_at BIGINT,
    agent_last_seen_at   BIGINT,
    agent_krl_version    BIGINT,
    agent_config_version BIGINT,
    sshd_version         TEXT,
    agent_version        TEXT,
    agent_error          TEXT    NOT NULL,
    sshd_ok              BOOLEAN
);

CREATE TABLE enroll_tokens (
    token_hash TEXT PRIMARY KEY,
    server_id  TEXT   NOT NULL REFERENCES servers (id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    used_at    BIGINT
);

CREATE TABLE policies (
    id   TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL
);

CREATE TABLE revocations (
    id           TEXT PRIMARY KEY,
    kind         TEXT   NOT NULL,
    target       TEXT   NOT NULL,
    reason       TEXT   NOT NULL,
    by_member_id TEXT,
    at           BIGINT NOT NULL,
    krl_version  BIGINT NOT NULL
);
CREATE INDEX revocations_at_idx ON revocations (at);

CREATE TABLE krl_entries (
    id            TEXT PRIMARY KEY,
    revocation_id TEXT   NOT NULL REFERENCES revocations (id),
    serial        BIGINT,
    public_key    TEXT,
    expires_at    BIGINT NOT NULL,
    CHECK ((serial IS NULL) <> (public_key IS NULL))
);
CREATE INDEX krl_entries_expiry_idx ON krl_entries (expires_at);

-- Audit log (TD-008): append-only, hash-chained. `details` is the canonical
-- JSON text the hash was computed over; it must not be re-encoded.
CREATE TABLE audit (
    seq          BIGINT PRIMARY KEY,
    at           BIGINT NOT NULL,
    source       TEXT   NOT NULL,
    kind         TEXT   NOT NULL,
    member_id    TEXT,
    member_login TEXT,
    device_id    TEXT,
    server_id    TEXT,
    server_name  TEXT,
    environment  TEXT,
    details      TEXT   NOT NULL,
    hash         TEXT   NOT NULL
);
CREATE INDEX audit_member_idx ON audit (member_id, seq);
CREATE INDEX audit_server_idx ON audit (server_id, seq);
CREATE INDEX audit_kind_idx ON audit (kind, seq);
CREATE INDEX audit_at_idx ON audit (at);

CREATE FUNCTION audit_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'the audit log is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_no_change
    BEFORE UPDATE OR DELETE ON audit
    FOR EACH ROW EXECUTE FUNCTION audit_append_only();
CREATE TRIGGER audit_no_truncate
    BEFORE TRUNCATE ON audit
    FOR EACH STATEMENT EXECUTE FUNCTION audit_append_only();

-- Head of the chain; its row lock serialises appends across server nodes.
CREATE TABLE audit_head (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    seq       BIGINT NOT NULL,
    hash      TEXT   NOT NULL
);
INSERT INTO audit_head (seq, hash)
VALUES (0, '0000000000000000000000000000000000000000000000000000000000000000');

-- Last audit record delivered to the SIEM; its row lock elects the exporter.
CREATE TABLE siem_cursor (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    seq       BIGINT NOT NULL
);
INSERT INTO siem_cursor (seq) VALUES (0);

CREATE TABLE presence (
    member_id         TEXT   NOT NULL,
    device_id         TEXT   NOT NULL,
    server_id         TEXT   NOT NULL REFERENCES servers (id) ON DELETE CASCADE,
    os_user           TEXT   NOT NULL,
    since             BIGINT NOT NULL,
    last_heartbeat_at BIGINT NOT NULL,
    PRIMARY KEY (device_id, server_id, os_user)
);
CREATE INDEX presence_heartbeat_idx ON presence (last_heartbeat_at);
