BEGIN;

-- No backfill or rewrite of History's hot messages table. Take only the
-- short lock needed to reference its existing (chat_id, seq) unique index;
-- don't queue subsequent writers behind this migration.
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.messages IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v13 messages for up; retry when traffic is quiet'
                    USING ERRCODE = 'P0263';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

CREATE TABLE history.message_mutation_events (
    chat_id UUID NOT NULL,
    seq BIGINT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('message.edited', 'message.hidden', 'message.deleted')),
    message_id UUID NOT NULL,
    message_seq BIGINT NOT NULL CHECK (message_seq BETWEEN 1 AND 9007199254740991),
    actor_id UUID NOT NULL,
    viewer_id UUID,
    occurred_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (chat_id, seq),
    FOREIGN KEY (chat_id, message_seq) REFERENCES history.messages (chat_id, seq),
    CHECK (seq > message_seq AND seq <= 9007199254740991),
    CHECK ((kind = 'message.hidden' AND viewer_id IS NOT DISTINCT FROM actor_id)
        OR (kind <> 'message.hidden' AND viewer_id IS NULL))
);

CREATE INDEX message_mutation_events_message_idx
    ON history.message_mutation_events (chat_id, message_seq, seq DESC);

-- The command key is common to all mutation kinds and targets. Only an opaque,
-- versioned request fingerprint and the original event reference are retained.
CREATE TABLE history.message_mutation_commands (
    chat_id UUID NOT NULL,
    actor_id UUID NOT NULL,
    command_id UUID NOT NULL,
    fingerprint_version SMALLINT NOT NULL CHECK (fingerprint_version > 0),
    fingerprint BYTEA NOT NULL CHECK (octet_length(fingerprint) = 32),
    event_seq BIGINT NOT NULL,
    PRIMARY KEY (chat_id, actor_id, command_id),
    FOREIGN KEY (chat_id, event_seq) REFERENCES history.message_mutation_events (chat_id, seq)
);

CREATE INDEX message_mutation_commands_event_idx
    ON history.message_mutation_commands (chat_id, event_seq);

-- The message row itself is the durable NEW and initial version: legacy
-- and current writes commit exactly one row, with the original ID, position
-- and timestamp. This avoids replaying notifications, copying payloads or
-- installing a trigger old writers could miss. Keep message tombstones in
-- later stages so neither NEW nor receipt targets disappear after deletion.
-- Consumers must authorize before reading this internal, unfiltered stream.
CREATE VIEW history.message_events AS
    SELECT m.chat_id, m.seq, 'message.new'::text AS kind, m.id AS message_id,
           m.seq AS message_seq, m.sender_id AS actor_id, NULL::uuid AS viewer_id,
           m.created_at AS occurred_at
    FROM history.messages m
    UNION ALL
    SELECT e.chat_id, e.seq, e.kind, e.message_id, e.message_seq, e.actor_id,
           e.viewer_id, e.occurred_at
    FROM history.message_mutation_events e;

-- Storage primitive for a future, already-authorized mutation transaction.
-- The caller must take the chat lock before any target/state lock, apply the
-- rights and visibility rules of the particular operation, persist current
-- state only for a non-duplicate, and commit all changes together. Not enabled
-- for the runtime role in #306, and not a public mutation or replay endpoint.
CREATE FUNCTION history.record_message_mutation(
    p_chat UUID, p_message UUID, p_actor UUID, p_command UUID, p_kind TEXT,
    p_fingerprint_version SMALLINT, p_fingerprint BYTEA
) RETURNS TABLE (event_seq BIGINT, duplicate BOOLEAN)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    watermark BIGINT;
    position BIGINT;
    sender UUID;
    saved history.message_mutation_commands%ROWTYPE;
    event history.message_mutation_events%ROWTYPE;
BEGIN
    SELECT c.last_seq INTO watermark FROM history.chats c
    WHERE c.id = p_chat AND c.type = 'personal' FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'message mutation forbidden' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM 1 FROM history.chat_members m
    WHERE m.chat_id = p_chat AND m.user_id = p_actor FOR KEY SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'message mutation forbidden' USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_command IS NULL OR p_command = '00000000-0000-0000-0000-000000000000'::uuid
        OR p_message IS NULL
        OR p_kind IS NULL OR p_kind NOT IN ('message.edited', 'message.hidden', 'message.deleted')
        OR p_fingerprint_version IS NULL OR p_fingerprint_version <= 0
        OR p_fingerprint IS NULL OR octet_length(p_fingerprint) <> 32 THEN
        RAISE EXCEPTION 'invalid mutation journal input' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT c.* INTO saved FROM history.message_mutation_commands c
    WHERE (c.chat_id, c.actor_id, c.command_id) = (p_chat, p_actor, p_command);
    IF FOUND THEN
        SELECT e.* INTO STRICT event FROM history.message_mutation_events e
        WHERE (e.chat_id, e.seq) = (p_chat, saved.event_seq);
        IF (event.kind, event.message_id, saved.fingerprint_version, saved.fingerprint)
           IS DISTINCT FROM (p_kind, p_message, p_fingerprint_version, p_fingerprint) THEN
            RAISE EXCEPTION 'message mutation command conflict' USING ERRCODE = 'P0266';
        END IF;
        RETURN QUERY SELECT saved.event_seq, true;
        RETURN;
    END IF;

    SELECT m.seq, m.sender_id INTO position, sender
    FROM history.messages m WHERE m.chat_id = p_chat AND m.id = p_message FOR KEY SHARE;
    IF NOT FOUND OR (p_kind <> 'message.hidden' AND sender <> p_actor) THEN
        RAISE EXCEPTION 'message mutation forbidden' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Both Save and this primitive advance the same transactional counter.
    -- Reject corrupt watermarks rather than reserving a position already used
    -- by a legacy creation. The existing message index bounds this check.
    IF EXISTS (SELECT FROM history.messages m WHERE m.chat_id = p_chat AND m.seq > watermark)
        OR EXISTS (SELECT FROM history.message_mutation_events e WHERE e.chat_id = p_chat AND e.seq > watermark) THEN
        RAISE EXCEPTION 'message event watermark behind journal' USING ERRCODE = 'P0267';
    END IF;
    IF watermark >= 9007199254740991 THEN
        RAISE EXCEPTION 'message event sequence exhausted' USING ERRCODE = 'numeric_value_out_of_range';
    END IF;
    UPDATE history.chats c SET last_seq = watermark + 1 WHERE c.id = p_chat;
    INSERT INTO history.message_mutation_events
        (chat_id, seq, kind, message_id, message_seq, actor_id, viewer_id, occurred_at)
    VALUES (p_chat, watermark + 1, p_kind, p_message, position, p_actor,
        CASE WHEN p_kind = 'message.hidden' THEN p_actor END, clock_timestamp());
    INSERT INTO history.message_mutation_commands
        (chat_id, actor_id, command_id, fingerprint_version, fingerprint, event_seq)
    VALUES (p_chat, p_actor, p_command, p_fingerprint_version, p_fingerprint, watermark + 1);
    RETURN QUERY SELECT watermark + 1, false;
END;
$$;

REVOKE ALL ON history.message_mutation_events, history.message_mutation_commands, history.message_events FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION history.record_message_mutation(uuid, uuid, uuid, uuid, text, smallint, bytea) FROM PUBLIC;

COMMIT;
