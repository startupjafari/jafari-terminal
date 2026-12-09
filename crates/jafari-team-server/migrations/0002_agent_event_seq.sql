-- Sequence number of the last sshd event recorded from a server's agent.
-- Delivery is at-least-once: a report whose answer was lost comes again, and
-- its events must not be written to the audit log twice.
ALTER TABLE servers ADD COLUMN agent_event_seq BIGINT;
