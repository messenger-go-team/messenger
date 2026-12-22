BEGIN;
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.chats, history.chat_members, history.group_member_state,
                history.group_membership_periods, history.messages, history.message_mutation_events,
                history.message_frame_gate, history.message_frame_owners, history.message_frame_lanes
                IN ACCESS EXCLUSIVE MODE NOWAIT;
            EXIT;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v14 tables for down' USING ERRCODE = 'P0269';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
    IF history.message_frame_enabled()
        OR EXISTS (SELECT FROM history.message_frame_owners WHERE NOT retired)
        OR EXISTS (SELECT FROM history.message_frame_lanes WHERE chat_id IS NOT NULL)
        OR EXISTS (SELECT FROM history.message_mutation_events)
        OR EXISTS (SELECT FROM history.message_mutation_commands) THEN
        RAISE EXCEPTION 'active message frame owners or recorded mutations prevent rollback' USING ERRCODE = 'P0270';
    END IF;
END;
$$;

DROP TRIGGER message_frame_mutation_guard ON history.message_mutation_events;
DROP TRIGGER message_frame_message_guard ON history.messages;
DROP TRIGGER message_frame_chat_guard ON history.chats;
DROP TRIGGER message_frame_legacy_member_guard ON history.chat_members;
DROP TRIGGER message_frame_member_guard ON history.group_member_state;
DROP TRIGGER message_frame_period_guard ON history.group_membership_periods;
DROP TRIGGER message_frame_truncate_messages ON history.messages;
DROP TRIGGER message_frame_truncate_chats ON history.chats;
DROP TRIGGER message_frame_truncate_members ON history.chat_members;
DROP TRIGGER message_frame_truncate_group_members ON history.group_member_state;
DROP TRIGGER message_frame_truncate_periods ON history.group_membership_periods;
DROP TRIGGER message_frame_truncate_mutations ON history.message_mutation_events;
DROP FUNCTION history.guard_message_frame_change();
DROP FUNCTION history.require_message_frame_quiescent(uuid,uuid,uuid);
DROP FUNCTION history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint);
DROP FUNCTION history.active_message_frame_owners(uuid);
DROP FUNCTION history.close_message_frame(uuid,bytea,smallint,bigint);
DROP FUNCTION history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid);
DROP FUNCTION history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea);
DROP FUNCTION history.lock_message_frame_schema();
DROP FUNCTION history.message_frame_owner_ready(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea);
DROP FUNCTION history.message_frame_pending(uuid,uuid);
DROP FUNCTION history.message_frame_enabled();
DROP TRIGGER keep_message_frame_gate ON history.message_frame_gate;
DROP FUNCTION history.keep_message_frame_gate();
DROP TABLE history.message_frame_lanes, history.message_frame_owners, history.message_frame_gate;
COMMIT;
