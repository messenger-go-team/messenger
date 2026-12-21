BEGIN;

-- Retry outside the lock queue so staging traffic keeps moving while the
-- migration waits for a quiet moment. No DDL precedes a refusal.
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.chats IN ACCESS EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v12 chats for up; retry when traffic is quiet'
                    USING ERRCODE = 'P0260';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- Every existing row starts with a NULL tombstone by construction. Avoid
-- scanning the whole table under the exclusive lock; NOT VALID still
-- checks every new or updated row. Runtime has no direct column UPDATE.
ALTER TABLE history.chats ADD COLUMN group_closed_at TIMESTAMPTZ,
    ADD CONSTRAINT chats_group_closed_at_chk
        CHECK (group_closed_at IS NULL OR group_kind IS NOT NULL) NOT VALID;

-- Keep the existing function identities and EXECUTE grants. The caller
-- still authorizes the operation in the same transaction on the chat lock.
CREATE OR REPLACE FUNCTION history.start_group_membership(p_chat UUID, p_user UUID, p_role TEXT) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    boundary BIGINT;
    period_id UUID;
BEGIN
    SELECT last_seq INTO boundary FROM history.chats
    WHERE id = p_chat AND group_kind IS NOT NULL AND group_closed_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF p_role IS NULL OR p_role NOT IN ('owner', 'member') THEN
        RAISE EXCEPTION 'invalid group membership role' USING ERRCODE = 'check_violation';
    END IF;
    SELECT current_membership_id INTO period_id FROM history.group_member_state
    WHERE chat_id = p_chat AND user_id = p_user FOR UPDATE;
    IF period_id IS NOT NULL THEN
        RETURN period_id;
    END IF;
    IF (p_role = 'owner' AND EXISTS (SELECT FROM history.group_member_state WHERE chat_id = p_chat))
        OR (p_role = 'member' AND NOT EXISTS (
            SELECT FROM history.group_member_state WHERE chat_id = p_chat AND role = 'owner'
        )) THEN
        RAISE EXCEPTION 'first membership must be the initial owner'
            USING ERRCODE = 'check_violation';
    END IF;
    -- A row lock alone does not refresh a REPEATABLE READ snapshot.
    -- Version the chat row for every real membership change, including
    -- first-time joins invisible in older snapshots. Do not change last_seq.
    UPDATE history.chats SET group_closed_at = group_closed_at WHERE id = p_chat;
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
    successor UUID;
    closed_at TIMESTAMPTZ;
BEGIN
    SELECT last_seq INTO boundary FROM history.chats
    WHERE id = p_chat AND group_kind IS NOT NULL AND group_closed_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;
    SELECT current_membership_id, role INTO active_period, active_role
    FROM history.group_member_state WHERE chat_id = p_chat AND user_id = p_user FOR UPDATE;
    IF NOT FOUND OR active_period IS NULL OR active_period IS DISTINCT FROM p_membership THEN
        RETURN false;
    END IF;
    UPDATE history.group_member_state SET current_membership_id = NULL, role = NULL
    WHERE chat_id = p_chat AND user_id = p_user;
    UPDATE history.group_membership_periods SET left_through_seq = boundary
    WHERE membership_id = p_membership;

    IF active_role = 'owner' THEN
        -- The old owner is already unset inside this transaction. The
        -- unique owner index remains valid when promoting the successor.
        SELECT s.user_id INTO successor
        FROM history.group_member_state s
        JOIN history.group_membership_periods p ON p.membership_id = s.current_membership_id
        WHERE s.chat_id = p_chat AND s.role = 'member'
        ORDER BY p.joined_at, s.user_id
        LIMIT 1;
        IF FOUND THEN
            UPDATE history.group_member_state SET role = 'owner'
            WHERE chat_id = p_chat AND user_id = successor;
        ELSE
            closed_at := clock_timestamp();
        END IF;
    END IF;
    -- Version the chat row also when a member leaves or the owner changes.
    UPDATE history.chats SET group_closed_at = closed_at WHERE id = p_chat;
    RETURN true;
END;
$$;

COMMIT;
