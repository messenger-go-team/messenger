BEGIN;

-- History continues serving during a release. An older reader can already
-- hold messages and then request chats (e.g. Later). Never wait on one
-- table while retaining another: each failed subtransaction drops all
-- partial locks before the next attempt.
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.chats, history.chat_members, history.messages IN ACCESS EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v9 tables for up; retry when traffic is quiet'
                    USING ERRCODE = 'P0252';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- NULL means a legacy chat; existing rows are not silently turned into
-- supported groups. Once set at creation, the pilot kind cannot change.
ALTER TABLE history.chats ADD COLUMN group_kind text,
    ADD CONSTRAINT chats_group_kind_chk
        CHECK (group_kind IS NULL OR (type = 'group' AND group_kind IN ('open', 'closed')));

CREATE FUNCTION history.keep_group_kind() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF OLD.group_kind IS DISTINCT FROM NEW.group_kind THEN
        RAISE EXCEPTION 'group kind must be set at creation and cannot change'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER keep_group_kind BEFORE UPDATE OF group_kind ON history.chats
FOR EACH ROW EXECUTE FUNCTION history.keep_group_kind();

-- A durable identity is not authorization. Existing binaries still insert
-- only chat_members for personal chats, so mirror those writes here.
CREATE TABLE history.chat_participants (
    chat_id UUID NOT NULL REFERENCES history.chats (id) ON DELETE CASCADE,
    user_id UUID NOT NULL,
    PRIMARY KEY (chat_id, user_id)
);
INSERT INTO history.chat_participants (chat_id, user_id)
SELECT chat_id, user_id FROM history.chat_members;

CREATE FUNCTION history.mirror_legacy_participant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF EXISTS (SELECT FROM history.chats WHERE id = NEW.chat_id AND group_kind IS NOT NULL) THEN
        RAISE EXCEPTION 'group membership does not belong in legacy chat_members'
            USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO history.chat_participants (chat_id, user_id)
    VALUES (NEW.chat_id, NEW.user_id) ON CONFLICT DO NOTHING;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION history.mirror_legacy_participant() FROM PUBLIC;
CREATE TRIGGER mirror_legacy_participant
BEFORE INSERT OR UPDATE OF chat_id, user_id ON history.chat_members
FOR EACH ROW EXECUTE FUNCTION history.mirror_legacy_participant();

CREATE TABLE history.group_membership_periods (
    membership_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chat_id UUID NOT NULL,
    user_id UUID NOT NULL,
    joined_at TIMESTAMPTZ NOT NULL,
    joined_after_seq BIGINT NOT NULL CHECK (joined_after_seq BETWEEN 0 AND 9007199254740991),
    left_through_seq BIGINT CHECK (left_through_seq BETWEEN joined_after_seq AND 9007199254740991),
    CONSTRAINT group_membership_period_identity_uq UNIQUE (chat_id, user_id, membership_id),
    CONSTRAINT group_membership_period_participant_fk FOREIGN KEY (chat_id, user_id)
        REFERENCES history.chat_participants (chat_id, user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX group_membership_one_open_uq
    ON history.group_membership_periods (chat_id, user_id) WHERE left_through_seq IS NULL;

CREATE TABLE history.group_member_state (
    chat_id UUID NOT NULL,
    user_id UUID NOT NULL,
    current_membership_id UUID,
    role TEXT CHECK (role IN ('owner', 'member')),
    last_delivered_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_delivered_seq BETWEEN 0 AND 9007199254740991),
    last_read_seq BIGINT NOT NULL DEFAULT 0 CHECK (last_read_seq BETWEEN 0 AND last_delivered_seq),
    PRIMARY KEY (chat_id, user_id),
    CONSTRAINT group_member_active_role_chk CHECK ((current_membership_id IS NULL) = (role IS NULL)),
    CONSTRAINT group_member_participant_fk FOREIGN KEY (chat_id, user_id)
        REFERENCES history.chat_participants (chat_id, user_id) ON DELETE CASCADE,
    CONSTRAINT group_member_period_fk FOREIGN KEY (chat_id, user_id, current_membership_id)
        REFERENCES history.group_membership_periods (chat_id, user_id, membership_id)
);
CREATE UNIQUE INDEX group_member_one_owner_uq ON history.group_member_state (chat_id) WHERE role = 'owner';
CREATE INDEX group_member_active_user_idx ON history.group_member_state (user_id, chat_id)
    WHERE current_membership_id IS NOT NULL;

-- Only these storage primitives write group membership. The caller must
-- authorize its operation inside the same transaction, on the chat lock;
-- neither function represents a user-facing operation or permission check.
CREATE FUNCTION history.start_group_membership(p_chat UUID, p_user UUID, p_role TEXT) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    boundary BIGINT;
    period_id UUID;
BEGIN
    SELECT last_seq INTO boundary FROM history.chats
    WHERE id = p_chat AND group_kind IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF p_role IS NULL OR p_role NOT IN ('owner', 'member') THEN
        RAISE EXCEPTION 'invalid group membership role' USING ERRCODE = 'check_violation';
    END IF;
    -- Lock existing state even for an idempotent return. A chat row lock
    -- alone cannot refresh a snapshot taken before a concurrent exit.
    SELECT current_membership_id INTO period_id FROM history.group_member_state
    WHERE chat_id = p_chat AND user_id = p_user FOR UPDATE;
    IF period_id IS NOT NULL THEN
        RETURN period_id;
    END IF;
    -- The initial owner is installed when the group is created (#351).
    -- Owner transfer/last exit is a separate transaction to implement in #353.
    IF (p_role = 'owner') = EXISTS (SELECT FROM history.group_member_state WHERE chat_id = p_chat) THEN
        RAISE EXCEPTION 'first membership must be the initial owner'
            USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO history.chat_participants (chat_id, user_id)
    VALUES (p_chat, p_user) ON CONFLICT DO NOTHING;
    INSERT INTO history.group_membership_periods (chat_id, user_id, joined_at, joined_after_seq)
    VALUES (p_chat, p_user, clock_timestamp(), boundary) RETURNING membership_id INTO period_id;
    INSERT INTO history.group_member_state (chat_id, user_id, current_membership_id, role)
    VALUES (p_chat, p_user, period_id, p_role)
    ON CONFLICT (chat_id, user_id) DO UPDATE SET
        current_membership_id = EXCLUDED.current_membership_id, role = EXCLUDED.role;
    RETURN period_id;
END;
$$;

CREATE FUNCTION history.end_group_membership(p_chat UUID, p_user UUID, p_membership UUID) RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    boundary BIGINT;
    active_period UUID;
    active_role TEXT;
BEGIN
    SELECT last_seq INTO boundary FROM history.chats
    WHERE id = p_chat AND group_kind IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    SELECT current_membership_id, role INTO active_period, active_role
    FROM history.group_member_state WHERE chat_id = p_chat AND user_id = p_user FOR UPDATE;
    IF NOT FOUND OR active_period IS NULL OR active_period IS DISTINCT FROM p_membership THEN
        RETURN false;
    END IF;
    IF active_role = 'owner' THEN
        RAISE EXCEPTION 'owner must be transferred or the group closed in the same transaction'
            USING ERRCODE = 'check_violation';
    END IF;
    UPDATE history.group_member_state SET current_membership_id = NULL, role = NULL
    WHERE chat_id = p_chat AND user_id = p_user;
    UPDATE history.group_membership_periods SET left_through_seq = boundary
    WHERE membership_id = p_membership;
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION history.start_group_membership(UUID, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION history.end_group_membership(UUID, UUID, UUID) FROM PUBLIC;

-- Retain the identity FK even after exit; require current authorization for
-- a new row instead. Legacy writes still use (and lock) chat_members.
ALTER TABLE history.messages DROP CONSTRAINT messages_sender_membership_fk,
    ADD CONSTRAINT messages_sender_participant_fk FOREIGN KEY (chat_id, sender_id)
        REFERENCES history.chat_participants (chat_id, user_id);

CREATE FUNCTION history.require_active_message_sender() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    kind TEXT;
    boundary BIGINT;
BEGIN
    SELECT group_kind INTO kind FROM history.chats WHERE id = NEW.chat_id;
    IF kind IS NULL THEN
        PERFORM FROM history.chat_members
        WHERE chat_id = NEW.chat_id AND user_id = NEW.sender_id FOR KEY SHARE;
    ELSE
        -- Lock the chat before member state, as in membership changes.
        -- Under REPEATABLE READ the state row lock rejects stale membership
        -- even when a concurrent exit did not update the chat row.
        SELECT last_seq INTO boundary FROM history.chats WHERE id = NEW.chat_id FOR UPDATE;
        PERFORM FROM history.group_member_state s
        JOIN history.group_membership_periods p ON p.membership_id = s.current_membership_id
        WHERE s.chat_id = NEW.chat_id AND s.user_id = NEW.sender_id
          AND NEW.seq > p.joined_after_seq AND NEW.seq <= boundary
        FOR SHARE OF s;
    END IF;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'message sender has no active membership for this sequence'
            USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION history.require_active_message_sender() FROM PUBLIC;
CREATE TRIGGER require_active_message_sender
BEFORE INSERT OR UPDATE OF chat_id, sender_id, seq ON history.messages
FOR EACH ROW EXECUTE FUNCTION history.require_active_message_sender();

COMMIT;
