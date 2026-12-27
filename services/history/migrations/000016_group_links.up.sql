BEGIN;

-- FK creation locks the existing parent tables. Never hold a partial set
-- while waiting behind live History traffic.
DO $$
BEGIN
    LOCK TABLE history.chats, history.group_membership_periods IN SHARE ROW EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock History group link parents for up; retry when traffic is quiet'
        USING ERRCODE = 'P0280';
END;
$$;

CREATE TABLE history.group_links (
    chat_id UUID PRIMARY KEY REFERENCES history.chats (id) ON DELETE CASCADE,
    -- Only the current owner can retrieve the current token through History.
    token BYTEA NOT NULL CHECK (octet_length(token) = 32),
    -- Resolve and join bind a digest, not a credential.
    token_digest BYTEA GENERATED ALWAYS AS (sha256(token)) STORED UNIQUE,
    revision UUID NOT NULL DEFAULT gen_random_uuid()
);

CREATE TABLE history.group_join_commands (
    chat_id UUID NOT NULL,
    user_id UUID NOT NULL,
    command_key UUID NOT NULL,
    membership_id UUID NOT NULL,
    PRIMARY KEY (chat_id, user_id, command_key),
    FOREIGN KEY (chat_id, user_id, membership_id)
        REFERENCES history.group_membership_periods (chat_id, user_id, membership_id) ON DELETE CASCADE
);

REVOKE ALL ON history.group_links, history.group_join_commands FROM PUBLIC;

COMMIT;
