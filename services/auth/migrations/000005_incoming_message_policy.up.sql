BEGIN;
DO $$ BEGIN
    LOCK TABLE auth.users, auth.contacts IN ACCESS EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock Auth v5 tables for up' USING ERRCODE = 'P0274';
END $$;

ALTER TABLE auth.users
    ADD COLUMN incoming_message_mode text NOT NULL DEFAULT 'all',
    ADD CONSTRAINT users_incoming_message_mode_chk
        CHECK (incoming_message_mode IN ('all', 'manual_contacts')) NOT VALID;

-- Owner-controlled, durable, initially disabled boundary. #324 deliberately
-- has no activation command. The message and block paths must be ready first.
CREATE TABLE auth.dm_policy_activation (
    singleton boolean PRIMARY KEY CHECK (singleton),
    enabled boolean NOT NULL DEFAULT false
);
INSERT INTO auth.dm_policy_activation(singleton) VALUES (true);

CREATE TABLE auth.contact_revisions (
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    contact_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision > 0),
    PRIMARY KEY (user_id, contact_id),
    CHECK (user_id <> contact_id)
);

-- Prevent clearing the supported activation boundary. A future cutover
-- cannot reclaim an earlier epoch by switching a per-replica flag.
CREATE FUNCTION auth.prevent_dm_policy_reset() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP <> 'UPDATE' THEN
        RAISE EXCEPTION 'DM activation row must be retained';
    END IF;
    IF OLD.enabled AND NOT NEW.enabled THEN
        RAISE EXCEPTION 'DM activation cannot be reset';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER dm_policy_no_reset BEFORE UPDATE OR DELETE
    ON auth.dm_policy_activation FOR EACH ROW EXECUTE FUNCTION auth.prevent_dm_policy_reset();
CREATE TRIGGER dm_policy_no_truncate BEFORE TRUNCATE
    ON auth.dm_policy_activation FOR EACH STATEMENT EXECUTE FUNCTION auth.prevent_dm_policy_reset();

-- Hold the common activation lock for every statement, even an old DELETE
-- of an absent contact. Before activation the legacy statements still work.
-- Afterwards reject incompatible writers rather than acknowledge an
-- unversioned change. The local marker distinguishes trusted Auth versions,
-- not hostile SQL users (the same process already owns contact writes).
CREATE FUNCTION auth.guard_dm_contact_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE active boolean;
BEGIN
    SELECT enabled INTO STRICT active FROM auth.dm_policy_activation
        WHERE singleton FOR SHARE;
    IF active THEN
        -- A parent account DELETE invokes the FK's own DELETE at nested
        -- trigger depth, even for zero contacts. Direct legacy DELETE,
        -- including a no-row DELETE, must never pass the statement guard.
        IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
            IF TG_LEVEL = 'STATEMENT' THEN
                RETURN NULL;
            END IF;
            -- Do not trust nesting or an outer modern writer marker:
            -- the FK parent must already have been deleted in this
            -- transaction. Runtime cannot DELETE accounts or install
            -- triggers on these tables.
            IF NOT EXISTS (SELECT FROM auth.users WHERE id = OLD.user_id)
                OR NOT EXISTS (SELECT FROM auth.users WHERE id = OLD.contact_id) THEN
                RETURN OLD;
            END IF;
            RAISE EXCEPTION 'nested contact delete has live parents' USING ERRCODE = 'P0277';
        ELSIF current_setting('messenger.dm_contact_writer', true) IS DISTINCT FROM 'v5' THEN
            RAISE EXCEPTION 'incompatible contact writer after DM policy activation' USING ERRCODE = 'P0277';
        END IF;
    END IF;
    IF TG_LEVEL = 'ROW' THEN
        RETURN OLD;
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER contacts_dm_writer BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
    ON auth.contacts FOR EACH STATEMENT EXECUTE FUNCTION auth.guard_dm_contact_write();
CREATE TRIGGER contacts_dm_cascade_guard BEFORE DELETE
    ON auth.contacts FOR EACH ROW EXECUTE FUNCTION auth.guard_dm_contact_write();

-- Modern writers lock the owner in a separate statement before changing
-- contacts, so waiting writers take a fresh snapshot. NO KEY UPDATE is
-- compatible with the FK key-share locks of inverse-direction contacts.
-- Future quota / block / accepted-event writers must use this lock order.
CREATE FUNCTION auth.lock_dm_contact_writer(owner_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE active boolean;
BEGIN
    SELECT enabled INTO STRICT active FROM auth.dm_policy_activation
        WHERE singleton FOR SHARE;
    PERFORM id FROM auth.users WHERE id = owner_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    PERFORM set_config('messenger.dm_contact_writer', 'v5', true);
    RETURN active;
END $$;
REVOKE ALL ON FUNCTION auth.prevent_dm_policy_reset(), auth.guard_dm_contact_write(),
    auth.lock_dm_contact_writer(uuid) FROM PUBLIC;

COMMIT;
