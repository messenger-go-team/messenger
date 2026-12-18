BEGIN;

DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.messages IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v10 messages for down; retry when traffic is quiet'
                    USING ERRCODE = 'P0255';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
    IF EXISTS (SELECT FROM history.messages WHERE reply_to_message_id IS NOT NULL) THEN
        RAISE EXCEPTION 'saved replies prevent History v10 downgrade' USING ERRCODE = 'P0256';
    END IF;
END;
$$;

ALTER TABLE history.messages DROP COLUMN reply_to_message_id;
COMMIT;
