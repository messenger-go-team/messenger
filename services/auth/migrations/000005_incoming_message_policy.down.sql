BEGIN;
DO $$ BEGIN
    LOCK TABLE auth.users, auth.contacts, auth.dm_policy_activation,
        auth.contact_revisions IN ACCESS EXCLUSIVE MODE NOWAIT;
    IF NOT EXISTS (SELECT FROM auth.dm_policy_activation WHERE singleton AND NOT enabled)
        OR EXISTS (SELECT FROM auth.users WHERE incoming_message_mode <> 'all')
        OR EXISTS (SELECT FROM auth.contact_revisions) THEN
        RAISE EXCEPTION 'active or retained DM policy data prevents Auth v5 downgrade' USING ERRCODE = 'P0275';
    END IF;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock Auth v5 tables for down' USING ERRCODE = 'P0276';
END $$;
DROP TRIGGER contacts_dm_writer ON auth.contacts;
DROP TRIGGER contacts_dm_cascade_guard ON auth.contacts;
DROP FUNCTION auth.guard_dm_contact_write(), auth.lock_dm_contact_writer(uuid);
DROP TABLE auth.contact_revisions, auth.dm_policy_activation;
DROP FUNCTION auth.prevent_dm_policy_reset();
ALTER TABLE auth.users DROP COLUMN incoming_message_mode;
COMMIT;
