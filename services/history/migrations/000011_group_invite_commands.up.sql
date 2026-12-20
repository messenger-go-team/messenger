BEGIN;

-- Adding the FK takes this lock on the existing parent. Fail quickly before
-- any DDL rather than queueing behind a writer and stalling personal chats.
DO $$
BEGIN
    LOCK TABLE history.chat_participants IN SHARE ROW EXCLUSIVE MODE NOWAIT;
EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION 'could not lock History v11 participants for up; retry when traffic is quiet'
        USING ERRCODE = 'P0257';
END;
$$;

-- Keep accepted commands (including no-ops) separate from membership periods:
-- replaying a command must never reactivate a user after a later exit.
CREATE TABLE history.group_invite_commands (
    chat_id UUID NOT NULL,
    inviter_id UUID NOT NULL,
    command_key UUID NOT NULL,
    username TEXT NOT NULL CHECK (username COLLATE "C" ~ '^[a-z0-9_]{3,32}$'),
    PRIMARY KEY (chat_id, inviter_id, command_key),
    FOREIGN KEY (chat_id, inviter_id)
        REFERENCES history.chat_participants (chat_id, user_id) ON DELETE CASCADE
);
REVOKE ALL ON history.group_invite_commands FROM PUBLIC;

COMMIT;
