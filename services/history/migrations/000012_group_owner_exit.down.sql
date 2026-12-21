BEGIN;

DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.chats IN ACCESS EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v12 chats for down; retry when traffic is quiet'
                    USING ERRCODE = 'P0261';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- Recheck under the table lock, closing the race with a live last exit
-- between the migrator's preflight and this migration.
DO $$
BEGIN
    IF EXISTS (SELECT FROM history.chats WHERE group_closed_at IS NOT NULL) THEN
        RAISE EXCEPTION 'closed groups prevent History v12 downgrade'
            USING ERRCODE = 'P0262';
    END IF;
END;
$$;

-- Restore exactly the pre-v12 primitives without losing their ACLs.
CREATE OR REPLACE FUNCTION history.start_group_membership(p_chat UUID, p_user UUID, p_role TEXT) RETURNS UUID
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

CREATE OR REPLACE FUNCTION history.end_group_membership(p_chat UUID, p_user UUID, p_membership UUID) RETURNS BOOLEAN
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

ALTER TABLE history.chats DROP COLUMN group_closed_at;

COMMIT;
