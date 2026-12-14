BEGIN;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM history.attachments) THEN
        RAISE EXCEPTION 'attachment metadata is not empty';
    END IF;
END $$;
DROP TABLE history.attachments;
COMMIT;
