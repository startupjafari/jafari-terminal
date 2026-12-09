-- Phase 3: the SSH gateway and session recording. Additive only.
--
-- Gateways themselves, their tokens, the space's recording settings and the
-- per-server gateway settings are small and read by id: they live in the
-- `records` table (records.rs, kinds `gateway*`). Sessions and recordings
-- grow with use and are filtered and purged by time, so they get tables.

-- One SSH session through a gateway. The columns are what lists filter and
-- retention purges by; `data` is the whole row as JSON (store/gateway.rs).
CREATE TABLE gateway_sessions (
    id          TEXT PRIMARY KEY,
    gateway_id  TEXT    NOT NULL,
    member_id   TEXT    NOT NULL,
    server_id   TEXT    NOT NULL,
    started_at  BIGINT  NOT NULL,
    ended_at    BIGINT,
    status      TEXT    NOT NULL,
    recorded    BOOLEAN NOT NULL,
    purged      BOOLEAN NOT NULL,
    data        TEXT    NOT NULL
);
CREATE INDEX gateway_sessions_started_idx ON gateway_sessions (started_at DESC, id DESC);
CREATE INDEX gateway_sessions_member_idx ON gateway_sessions (member_id, started_at DESC);
CREATE INDEX gateway_sessions_server_idx ON gateway_sessions (server_id, started_at DESC);
CREATE INDEX gateway_sessions_live_idx ON gateway_sessions (gateway_id) WHERE status = 'live';
CREATE INDEX gateway_sessions_purge_idx ON gateway_sessions (ended_at) WHERE recorded AND NOT purged;

-- The asciicast of a recorded session, in the chunks the gateway uploaded.
-- `chain` is the SHA-256 chain value after this chunk (proto gateway.rs).
CREATE TABLE gateway_recording_chunks (
    session_id TEXT   NOT NULL,
    seq        BIGINT NOT NULL,
    data       BYTEA  NOT NULL,
    chain      TEXT   NOT NULL,
    at         BIGINT NOT NULL,
    PRIMARY KEY (session_id, seq)
);
