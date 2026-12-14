BEGIN;
LOCK TABLE history.attachments IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM history.attachments) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0248', MESSAGE = 'attachment metadata is not empty';
    END IF;
END $$;
DROP TABLE history.attachments;
COMMIT;
