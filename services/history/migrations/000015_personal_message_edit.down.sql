BEGIN;
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.messages, history.message_edit_gate, history.message_original_send_fingerprints,
                history.message_mutation_events, history.message_mutation_commands
                IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v15 tables for down' USING ERRCODE = 'P0272';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
    IF (SELECT enabled FROM history.message_edit_gate WHERE singleton) IS DISTINCT FROM false
        OR EXISTS (SELECT FROM history.message_original_send_fingerprints)
        OR EXISTS (SELECT FROM history.message_mutation_events)
        OR EXISTS (SELECT FROM history.message_mutation_commands) THEN
        RAISE EXCEPTION 'enabled edit gate or recorded mutations prevent History v15 downgrade' USING ERRCODE = 'P0273';
    END IF;
END;
$$;
DROP FUNCTION history.edit_personal_message(uuid,uuid,uuid,uuid,text,boolean);
DROP FUNCTION history.check_original_personal_send(uuid,uuid,uuid,text,uuid,uuid[]);
DROP FUNCTION history.message_edit_enabled();
DROP FUNCTION history.message_edit_frame_pending(uuid,uuid);
DROP FUNCTION history.original_send_fingerprint_v1(uuid,text,uuid,uuid[]);
DROP TABLE history.message_original_send_fingerprints, history.message_edit_gate;
COMMIT;
