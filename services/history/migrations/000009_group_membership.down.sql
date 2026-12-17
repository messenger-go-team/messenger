BEGIN;

-- History continues serving during a release. An older reader can already
-- hold messages and then request chats (e.g. Later). Never wait on one
-- table while retaining another: each failed subtransaction drops all
-- partial locks before the next attempt.
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.chats, history.chat_members, history.messages,
                history.chat_participants, history.group_member_state, history.group_membership_periods
                IN ACCESS EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v9 tables for down; retry when traffic is quiet'
                    USING ERRCODE = 'P0253';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

-- Keep the schema on v9 after group use. Restoring the previous software
-- still works on v9; schema downgrade cannot discard membership history.
DO $$
BEGIN
    IF EXISTS (SELECT FROM history.chats WHERE group_kind IS NOT NULL) OR
       EXISTS (
           SELECT FROM history.messages m
           WHERE NOT EXISTS (
               SELECT FROM history.chat_members c
               WHERE c.chat_id = m.chat_id AND c.user_id = m.sender_id
           )
       ) THEN
        RAISE EXCEPTION 'group data or retained authors prevent History v9 downgrade'
            USING ERRCODE = 'P0251';
    END IF;
END;
$$;

DROP TRIGGER require_active_message_sender ON history.messages;
DROP FUNCTION history.require_active_message_sender();
ALTER TABLE history.messages DROP CONSTRAINT messages_sender_participant_fk,
    ADD CONSTRAINT messages_sender_membership_fk FOREIGN KEY (chat_id, sender_id)
        REFERENCES history.chat_members (chat_id, user_id);
DROP FUNCTION history.end_group_membership(UUID, UUID, UUID);
DROP FUNCTION history.start_group_membership(UUID, UUID, TEXT);
DROP TABLE history.group_member_state;
DROP TABLE history.group_membership_periods;
DROP TRIGGER mirror_legacy_participant ON history.chat_members;
DROP FUNCTION history.mirror_legacy_participant();
DROP TABLE history.chat_participants;
DROP TRIGGER keep_group_kind ON history.chats;
DROP FUNCTION history.keep_group_kind();
ALTER TABLE history.chats DROP COLUMN group_kind;

COMMIT;
