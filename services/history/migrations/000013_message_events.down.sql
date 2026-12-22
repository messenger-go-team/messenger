BEGIN;

DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            -- Lock the view and its base tables together before dropping the
            -- view or its foreign keys; do not queue behind a live reader.
            LOCK TABLE history.message_events, history.message_mutation_commands
                IN ACCESS EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v13 journal for down; retry when traffic is quiet'
                    USING ERRCODE = 'P0264';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- Recheck under lock: a command can commit after the migrator's preflight.
DO $$
BEGIN
    IF EXISTS (SELECT FROM history.message_mutation_events)
        OR EXISTS (SELECT FROM history.message_mutation_commands) THEN
        RAISE EXCEPTION 'message mutations prevent History v13 downgrade'
            USING ERRCODE = 'P0265';
    END IF;
END;
$$;

DROP VIEW history.message_events;
DROP FUNCTION history.record_message_mutation(uuid, uuid, uuid, uuid, text, smallint, bytea);
DROP TABLE history.message_mutation_commands;
DROP TABLE history.message_mutation_events;

COMMIT;
