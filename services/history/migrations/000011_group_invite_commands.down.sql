BEGIN;

DO $$
BEGIN
    -- Drop the FK only when both sides can be acquired without waiting.
    LOCK TABLE history.chat_participants, history.group_invite_commands IN ACCESS EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock History v11 tables for down; retry when traffic is quiet'
        USING ERRCODE = 'P0258';
END;
$$;
DO $$
BEGIN
    IF EXISTS (SELECT FROM history.group_invite_commands) THEN
        RAISE EXCEPTION 'accepted group invitations prevent History v11 downgrade'
            USING ERRCODE = 'P0259';
    END IF;
END;
$$;
DROP TABLE history.group_invite_commands;

COMMIT;
