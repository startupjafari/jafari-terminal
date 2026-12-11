-- Phase 2 ("control"). Additive only: a phase 1 binary must refuse to start
-- on this schema (it is newer than it knows), a phase 2 binary reads every
-- phase 1 row unchanged.

-- Typed JSON objects with defaults for everything absent (model.rs: SpaceExt,
-- MemberExt, ServerExt, LoginExt). The server reads them whole and never
-- filters inside them.
ALTER TABLE space   ADD COLUMN ext TEXT NOT NULL DEFAULT '{}';
ALTER TABLE members ADD COLUMN ext TEXT NOT NULL DEFAULT '{}';
ALTER TABLE servers ADD COLUMN ext TEXT NOT NULL DEFAULT '{}';
ALTER TABLE logins  ADD COLUMN ext TEXT NOT NULL DEFAULT '{}';

-- Who asked for a pending login: shown on the confirmation screen, and the
-- bound on how many pending logins one address may hold.
ALTER TABLE logins ADD COLUMN requester_ip TEXT NOT NULL DEFAULT '';
CREATE INDEX logins_requester_idx ON logins (requester_ip, created_at);

-- A Terminal session belongs to one device once it has registered or used it.
ALTER TABLE sessions ADD COLUMN device_id TEXT;
CREATE INDEX sessions_device_idx ON sessions (device_id);

-- CA rotation: which CA signed a certificate (NULL = the first user CA, the
-- only one before any rotation), and when a CA stopped being trusted.
ALTER TABLE certificates ADD COLUMN ca_id TEXT;
CREATE INDEX certificates_ca_idx ON certificates (ca_id, valid_before);
ALTER TABLE cas ADD COLUMN retired_at BIGINT;

-- Phase 2 objects that are read by kind and id only: access requests, pending
-- (four-eyes) changes, notifications, break-glass certificates, SCIM groups.
-- `data` is the JSON of the row type (records.rs); `sort_at` orders a list.
CREATE TABLE records (
    kind    TEXT   NOT NULL,
    id      TEXT   NOT NULL,
    data    TEXT   NOT NULL,
    sort_at BIGINT NOT NULL,
    PRIMARY KEY (kind, id)
);
CREATE INDEX records_kind_sort_idx ON records (kind, sort_at DESC);
