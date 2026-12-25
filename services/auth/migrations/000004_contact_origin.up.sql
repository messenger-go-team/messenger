BEGIN;
DO $$ BEGIN
    LOCK TABLE auth.contacts IN ACCESS EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock Auth v4 contacts for up' USING ERRCODE = 'P0271';
END $$;
-- A constant default marks every existing row and still-tagless legacy
-- insertion as manual. NOT VALID avoids scanning the table under the DDL lock;
-- old rows have the same valid default, and every new write is checked.
ALTER TABLE auth.contacts
    ADD COLUMN origin text NOT NULL DEFAULT 'manual',
    ADD CONSTRAINT contacts_origin_chk CHECK (origin IN ('manual', 'auto')) NOT VALID;
COMMIT;
