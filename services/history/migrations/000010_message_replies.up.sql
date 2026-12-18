BEGIN;

-- Take a single metadata lock without queuing behind active History reads.
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.messages IN ACCESS EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v10 messages for up; retry when traffic is quiet'
                    USING ERRCODE = 'P0254';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- Existing rows get NULL without rewriting the heap. Do not attach an FK
-- to the original: its deletion must keep reply identity, has_reply and
-- exact idempotent retry intact, without storing or returning old content.
ALTER TABLE history.messages ADD COLUMN reply_to_message_id UUID;
ALTER TABLE history.messages ADD CONSTRAINT messages_reply_target_chk
    CHECK (reply_to_message_id <> id AND reply_to_message_id <> '00000000-0000-0000-0000-000000000000'::uuid)
    NOT VALID;

COMMIT;
