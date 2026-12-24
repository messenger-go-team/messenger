BEGIN;
DO $$ BEGIN
    LOCK TABLE auth.contacts IN ACCESS EXCLUSIVE MODE NOWAIT;
    IF EXISTS (SELECT FROM auth.contacts WHERE origin <> 'manual') THEN
        RAISE EXCEPTION 'automatic contacts prevent Auth v4 downgrade' USING ERRCODE = 'P0272';
    END IF;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock Auth v4 contacts for down' USING ERRCODE = 'P0273';
END $$;
ALTER TABLE auth.contacts DROP COLUMN origin;
COMMIT;
