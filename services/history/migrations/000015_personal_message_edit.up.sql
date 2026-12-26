BEGIN;
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.messages, history.message_mutation_events, history.message_mutation_commands
                IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v15 tables for up' USING ERRCODE = 'P0271';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
    -- The prior release could not write mutations at runtime. If a database
    -- owner wrote them anyway, source fingerprints cannot be trusted.
    IF EXISTS (SELECT FROM history.message_mutation_events)
        OR EXISTS (SELECT FROM history.message_mutation_commands) THEN
        RAISE EXCEPTION 'cannot establish original send fingerprints on a pre-mutated History database'
            USING ERRCODE = 'P0271';
    END IF;
END;
$$;

CREATE TABLE history.message_edit_gate (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    enabled boolean NOT NULL DEFAULT false
);
INSERT INTO history.message_edit_gate DEFAULT VALUES;

-- Insert only on the first edit, while the original row and files still
-- describe the initial send. No copy of body or old attachment metadata.
CREATE TABLE history.message_original_send_fingerprints (
    message_id uuid PRIMARY KEY REFERENCES history.messages(id),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32)
);

CREATE FUNCTION history.original_send_fingerprint_v1(
    p_message uuid, p_body text, p_reply uuid, p_files uuid[]
) RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT sha256(
        convert_to('tiding/original-send/v1','UTF8') || uuid_send(p_message)
        || int4send(octet_length(convert_to(p_body,'UTF8'))) || convert_to(p_body,'UTF8')
        || CASE WHEN p_reply IS NULL THEN '\x00'::bytea ELSE '\x01'::bytea || uuid_send(p_reply) END
        || int4send(cardinality(p_files))
        || COALESCE((SELECT string_agg(uuid_send(f),'\x'::bytea ORDER BY n)
                     FROM unnest(p_files) WITH ORDINALITY AS files(f,n)), '\x'::bytea)
    );
$$;

CREATE FUNCTION history.message_edit_enabled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT enabled FROM history.message_edit_gate WHERE singleton;
$$;

-- A text edit changes only frames for the one message, for every viewer.
-- Reply frames carry no source excerpt. The caller holds chat-level writer
-- priority, and v14 guards still recheck durable lanes in the writer.
CREATE FUNCTION history.message_edit_frame_pending(p_chat uuid, p_message uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (SELECT FROM history.message_frame_lanes WHERE chat_id=p_chat AND message_id=p_message);
$$;

-- Caller already holds the send transaction's chat and membership locks.
-- No stored fingerprint or message content crosses this boundary. NULL match
-- means the original still lives in the message row and legacy comparison applies.
CREATE FUNCTION history.check_original_personal_send(
    p_chat uuid, p_message uuid, p_actor uuid, p_body text, p_reply uuid, p_files uuid[]
) RETURNS TABLE (matches boolean, suppressed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT f.fingerprint = history.original_send_fingerprint_v1(p_message,p_body,p_reply,p_files),
           EXISTS (SELECT FROM history.message_mutation_events e
                   WHERE e.chat_id=m.chat_id AND e.message_seq=m.seq AND e.message_id=m.id
                     AND (e.kind='message.deleted' OR (e.kind='message.hidden' AND e.viewer_id=p_actor)))
    FROM history.messages m
    JOIN history.chats c ON c.id=m.chat_id AND c.type='personal'
    JOIN history.chat_members cm ON cm.chat_id=c.id AND cm.user_id=p_actor
    LEFT JOIN history.message_original_send_fingerprints f ON f.message_id=m.id
    WHERE (m.chat_id,m.id,m.sender_id)=(p_chat,p_message,p_actor);
$$;

-- Scoped writer, not a grant to update messages or append arbitrary journal
-- entries. The replay-only probe takes no frame priority and cannot write.
-- A new edit needs #308 writer priority and the checked v14 frame guard.
CREATE FUNCTION history.edit_personal_message(
    p_chat uuid, p_message uuid, p_actor uuid, p_command uuid, p_body text, p_replay_only boolean
) RETURNS TABLE (event_seq bigint, original_seq bigint, duplicate boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    active boolean;
    fingerprint bytea;
    old_event record;
    target history.messages%ROWTYPE;
    files uuid[];
    position bigint;
BEGIN
    IF p_replay_only IS NULL THEN
        RAISE EXCEPTION 'invalid message edit mode' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT enabled INTO STRICT active FROM history.message_edit_gate WHERE singleton FOR SHARE NOWAIT;
    IF p_replay_only THEN
        -- An outsider does not wait behind writes in an existing chat.
        -- This is only an early denial; the locked check below is decisive.
        IF NOT EXISTS (SELECT FROM history.chats c JOIN history.chat_members m ON m.chat_id=c.id
                       WHERE c.type='personal' AND c.id=p_chat AND m.user_id=p_actor) THEN
            RAISE EXCEPTION 'message edit forbidden' USING ERRCODE = 'P0274';
        END IF;
        PERFORM FROM history.chats c WHERE c.id=p_chat AND c.type='personal' FOR KEY SHARE;
    ELSE
        IF NOT history.lock_message_frame_schema() THEN
            RAISE EXCEPTION 'guarded message transport unavailable' USING ERRCODE = 'lock_not_available';
        END IF;
        PERFORM FROM history.chats c WHERE c.id=p_chat AND c.type='personal' FOR UPDATE;
    END IF;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'message edit forbidden' USING ERRCODE = 'P0274';
    END IF;
    PERFORM FROM history.chat_members m WHERE (m.chat_id,m.user_id)=(p_chat,p_actor) FOR KEY SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'message edit forbidden' USING ERRCODE = 'P0274';
    END IF;
    -- Exact Unicode White_Space set, as used by Go. PostgreSQL UTF-8 text
    -- itself rejects invalid encoding and U+0000.
    IF p_message IS NULL OR p_command IS NULL OR substring(p_command::text,15,1)<>'4'
        OR substring(p_command::text,20,1) NOT IN ('8','9','a','b')
        OR p_body IS NULL OR char_length(p_body)>4096
        OR (p_body<>'' AND translate(p_body,
            U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000','')='') THEN
        RAISE EXCEPTION 'invalid message edit' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    fingerprint := sha256(convert_to('tiding/edit/v1','UTF8') || uuid_send(p_command) || uuid_send(p_message)
                          || convert_to(p_body,'UTF8'));

    -- Retry after membership, before current visibility. It contains only the
    -- original IDs/positions, not the current state or the earlier text.
    SELECT j.event_seq, j.fingerprint_version, j.fingerprint, e.kind, e.message_id, e.message_seq
    INTO old_event FROM history.message_mutation_commands j
    JOIN history.message_mutation_events e ON (e.chat_id,e.seq)=(j.chat_id,j.event_seq)
    WHERE (j.chat_id,j.actor_id,j.command_id)=(p_chat,p_actor,p_command);
    IF FOUND THEN
        IF (old_event.kind,old_event.message_id,old_event.fingerprint_version,old_event.fingerprint)
           IS DISTINCT FROM ('message.edited'::text,p_message,1::smallint,fingerprint) THEN
            RAISE EXCEPTION 'message mutation command conflict' USING ERRCODE = 'P0266';
        END IF;
        RETURN QUERY SELECT old_event.event_seq,old_event.message_seq,true;
        RETURN;
    END IF;
    -- Closing writes never suppresses a receipt that already committed.
    -- A changed fingerprint has conflicted above; only a new key is gated.
    IF NOT active THEN
        RAISE EXCEPTION 'message edit disabled' USING ERRCODE = 'P0276';
    END IF;
    IF p_replay_only THEN
        -- Reject a command already known to be invalid before it waits on
        -- someone else's durable frame. The writer rechecks under row locks.
        SELECT m.id,m.seq INTO target.id,target.seq FROM history.messages m
            WHERE (m.chat_id,m.id,m.sender_id)=(p_chat,p_message,p_actor);
    ELSE
        SELECT m.* INTO target FROM history.messages m
            WHERE (m.chat_id,m.id,m.sender_id)=(p_chat,p_message,p_actor) FOR UPDATE;
    END IF;
    IF NOT FOUND OR EXISTS (SELECT FROM history.message_mutation_events e
        WHERE e.chat_id=p_chat AND e.message_seq=target.seq AND e.message_id=p_message
          AND (e.kind='message.deleted' OR (e.kind='message.hidden' AND e.viewer_id=p_actor))) THEN
        RAISE EXCEPTION 'message edit forbidden' USING ERRCODE = 'P0274';
    END IF;
    IF p_body='' AND NOT EXISTS (SELECT FROM history.attachments a WHERE a.message_id=p_message) THEN
        RAISE EXCEPTION 'empty message edit without files' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_replay_only THEN
        RETURN;
    END IF;
    SELECT ARRAY(SELECT a.id FROM history.attachments a WHERE a.message_id=p_message ORDER BY a.position)
    INTO files;

    -- Lock order: priority, chat, membership, target. The original source
    -- fingerprint and event are rolled back if the update or commit fails.
    PERFORM history.require_message_frame_quiescent(p_chat,p_message,NULL);
    INSERT INTO history.message_original_send_fingerprints(message_id,fingerprint)
    VALUES(p_message,history.original_send_fingerprint_v1(p_message,target.body,target.reply_to_message_id,files))
    ON CONFLICT (message_id) DO NOTHING;
    SELECT e.event_seq INTO STRICT position
    FROM history.record_message_mutation(p_chat,p_message,p_actor,p_command,'message.edited',1::smallint,fingerprint) e;
    UPDATE history.messages m SET body=p_body WHERE m.id=p_message;
    RETURN QUERY SELECT position,target.seq,false;
END;
$$;

REVOKE ALL ON history.message_edit_gate, history.message_original_send_fingerprints FROM PUBLIC;
REVOKE ALL ON FUNCTION history.message_edit_enabled(), history.message_edit_frame_pending(uuid,uuid),
    history.original_send_fingerprint_v1(uuid,text,uuid,uuid[]),
    history.check_original_personal_send(uuid,uuid,uuid,text,uuid,uuid[]),
    history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean) FROM PUBLIC;
COMMIT;
