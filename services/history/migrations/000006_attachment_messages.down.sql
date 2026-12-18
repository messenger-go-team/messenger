BEGIN;
LOCK TABLE history.messages IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM history.messages WHERE body = '') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0250', MESSAGE = 'messages without text prevent rollback';
    END IF;
END $$;
ALTER TABLE history.messages DROP CONSTRAINT messages_body_length_chk,
    ADD CONSTRAINT messages_body_length_chk CHECK (char_length(body) BETWEEN 1 AND 4096);
COMMIT;
