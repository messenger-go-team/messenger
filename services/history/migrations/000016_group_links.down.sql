BEGIN;

DO $$
BEGIN
    LOCK TABLE history.chats, history.group_membership_periods,
        history.group_links, history.group_join_commands IN ACCESS EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock History group link tables for down; retry when traffic is quiet'
        USING ERRCODE = 'P0281';
END;
$$;

-- An issued link or accepted key is durable. A binary rollback leaves both
-- tables and all membership periods in place for a later redeploy.
DO $$
BEGIN
    IF EXISTS (SELECT FROM history.group_links) OR EXISTS (SELECT FROM history.group_join_commands) THEN
        RAISE EXCEPTION 'issued group links or accepted join commands prevent schema downgrade'
            USING ERRCODE = 'P0282';
    END IF;
END;
$$;

DROP TABLE history.group_join_commands;
DROP TABLE history.group_links;

COMMIT;
