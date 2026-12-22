BEGIN;

-- Install only if we can take all trigger locks together. Failed attempts
-- roll back their subtransactions before retrying.
DO $$
BEGIN
    FOR attempt IN 1..20 LOOP
        BEGIN
            LOCK TABLE history.chats, history.chat_members, history.group_member_state,
                history.group_membership_periods, history.messages, history.message_mutation_events
                IN SHARE ROW EXCLUSIVE MODE NOWAIT;
            RETURN;
        EXCEPTION WHEN lock_not_available THEN
            IF attempt = 20 THEN
                RAISE EXCEPTION 'could not lock History v14 tables for up'
                    USING ERRCODE = 'P0268';
            END IF;
        END;
        PERFORM pg_sleep(0.05);
    END LOOP;
END;
$$;

CREATE TABLE history.message_frame_gate (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    enabled boolean NOT NULL DEFAULT false
);
INSERT INTO history.message_frame_gate DEFAULT VALUES;

-- Retired owner generations are tombstones, not reusable leases.
CREATE TABLE history.message_frame_owners (
    owner_id uuid PRIMARY KEY,
    installation_id uuid NOT NULL,
    boot_id uuid NOT NULL,
    root_device bigint NOT NULL CHECK (root_device >= 0),
    root_inode bigint NOT NULL CHECK (root_inode > 0),
    owner_device bigint NOT NULL CHECK (owner_device = root_device),
    owner_inode bigint NOT NULL CHECK (owner_inode > 0),
    capability_hash bytea NOT NULL CHECK (octet_length(capability_hash) = 32),
    retired boolean NOT NULL DEFAULT false
);

-- A bounded number of lanes per owner store the *latest* generation even
-- after close, protecting against an Acquire arriving after its Close.
CREATE TABLE history.message_frame_lanes (
    owner_id uuid NOT NULL REFERENCES history.message_frame_owners(owner_id),
    lane smallint NOT NULL CHECK (lane BETWEEN 1 AND 32),
    generation bigint NOT NULL CHECK (generation > 0),
    chat_id uuid,
    message_id uuid,
    viewer_id uuid,
    PRIMARY KEY (owner_id, lane),
    CHECK ((chat_id IS NULL) = (message_id IS NULL) AND (chat_id IS NULL) = (viewer_id IS NULL))
);
CREATE INDEX message_frame_open_idx
    ON history.message_frame_lanes(chat_id, message_id, viewer_id) WHERE chat_id IS NOT NULL;

-- Disabling a live gate would let the visibility writer pass while an old
-- frame still holds a grant, which is not an allowed rollback.
CREATE FUNCTION history.keep_message_frame_gate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF OLD.enabled AND NOT NEW.enabled AND (
         EXISTS (SELECT FROM history.message_frame_owners WHERE NOT retired)
         OR EXISTS (SELECT FROM history.message_frame_lanes WHERE chat_id IS NOT NULL)
         OR EXISTS (SELECT FROM history.message_mutation_events)
         OR EXISTS (SELECT FROM history.message_mutation_commands)) THEN
        RAISE EXCEPTION 'guarded message transport has not quiesced'
           USING ERRCODE = 'lock_not_available';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER keep_message_frame_gate BEFORE UPDATE OF enabled ON history.message_frame_gate
    FOR EACH ROW EXECUTE FUNCTION history.keep_message_frame_gate();

CREATE FUNCTION history.message_frame_enabled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT enabled FROM history.message_frame_gate WHERE singleton;
$$;

CREATE FUNCTION history.register_message_frame_owner(
    p_owner uuid, p_installation uuid, p_boot uuid, p_root_dev bigint, p_root_ino bigint,
    p_device bigint, p_inode bigint, p_hash bytea
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM FROM history.message_frame_gate WHERE singleton AND enabled FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO history.message_frame_owners
        (owner_id, installation_id, boot_id, root_device, root_inode, owner_device, owner_inode, capability_hash)
    VALUES (p_owner, p_installation, p_boot, p_root_dev, p_root_ino, p_device, p_inode, p_hash)
    ON CONFLICT (owner_id) DO NOTHING;
    IF FOUND THEN RETURN true; END IF;
    RETURN EXISTS (SELECT FROM history.message_frame_owners o
        WHERE o.owner_id=p_owner AND NOT o.retired AND
        (o.installation_id,o.boot_id,o.root_device,o.root_inode,o.owner_device,o.owner_inode,o.capability_hash)
        = (p_installation,p_boot,p_root_dev,p_root_ino,p_device,p_inode,p_hash));
END;
$$;

CREATE FUNCTION history.open_message_frame(
    p_owner uuid, p_hash bytea, p_lane smallint, p_generation bigint,
    p_chat uuid, p_message uuid, p_viewer uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM FROM history.message_frame_gate WHERE singleton AND enabled FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM FROM history.message_frame_owners
        WHERE owner_id=p_owner AND NOT retired AND capability_hash=p_hash FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    -- The caller acquired the shared chat fence in a *prior statement*, then
    -- checked the actual projection at READ COMMITTED. This repeats the same
    -- lock defensively, never substitutes for the caller's fresh snapshot.
    IF current_setting('transaction_isolation') <> 'read committed'
        OR NOT pg_try_advisory_xact_lock_shared(139, hashtext(p_chat::text)) THEN
        RETURN false;
    END IF;
    IF p_generation <> 1 AND NOT EXISTS (SELECT FROM history.message_frame_lanes
        WHERE owner_id=p_owner AND lane=p_lane AND chat_id IS NULL AND generation=p_generation-1) THEN
        RETURN false;
    END IF;
    INSERT INTO history.message_frame_lanes AS l(owner_id,lane,generation,chat_id,message_id,viewer_id)
        VALUES (p_owner,p_lane,p_generation,p_chat,p_message,p_viewer)
        ON CONFLICT(owner_id,lane) DO UPDATE SET
          generation=EXCLUDED.generation,chat_id=EXCLUDED.chat_id,
          message_id=EXCLUDED.message_id,viewer_id=EXCLUDED.viewer_id
        WHERE l.chat_id IS NULL AND l.generation=EXCLUDED.generation-1;
    RETURN FOUND;
END;
$$;

CREATE FUNCTION history.close_message_frame(p_owner uuid, p_hash bytea, p_lane smallint, p_generation bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    PERFORM FROM history.message_frame_owners
        WHERE owner_id=p_owner AND NOT retired AND capability_hash=p_hash FOR SHARE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
    IF p_generation <> 1 AND NOT EXISTS (SELECT FROM history.message_frame_lanes
        WHERE owner_id=p_owner AND lane=p_lane AND
            (generation>=p_generation OR (generation=p_generation-1 AND chat_id IS NULL))) THEN
        RETURN false;
    END IF;
    INSERT INTO history.message_frame_lanes AS l(owner_id,lane,generation)
        VALUES (p_owner,p_lane,p_generation)
        ON CONFLICT(owner_id,lane) DO UPDATE SET
          generation=EXCLUDED.generation,chat_id=NULL,message_id=NULL,viewer_id=NULL
        WHERE l.generation=EXCLUDED.generation
            OR (l.chat_id IS NULL AND l.generation=EXCLUDED.generation-1);
    RETURN FOUND OR EXISTS (SELECT FROM history.message_frame_lanes
        WHERE owner_id=p_owner AND lane=p_lane AND generation>p_generation);
END;
$$;

CREATE FUNCTION history.active_message_frame_owners(p_after uuid)
RETURNS TABLE(owner_id uuid, installation_id uuid, boot_id uuid, root_device bigint,
    root_inode bigint, owner_device bigint, owner_inode bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT o.owner_id,o.installation_id,o.boot_id,o.root_device,o.root_inode,o.owner_device,o.owner_inode
    FROM history.message_frame_owners o
    WHERE NOT o.retired AND (p_after IS NULL OR o.owner_id>p_after)
    ORDER BY o.owner_id LIMIT 32;
$$;

CREATE FUNCTION history.retire_message_frame_owner(
    p_owner uuid, p_installation uuid, p_boot uuid, p_root_dev bigint, p_root_ino bigint,
    p_device bigint, p_inode bigint
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    -- Called only by the local History reaper while it actually holds the
    -- original owner's kernel lock. A timeout is not terminal evidence.
    UPDATE history.message_frame_owners o SET retired=true
    WHERE o.owner_id=p_owner AND NOT o.retired AND
    (o.installation_id,o.boot_id,o.root_device,o.root_inode,o.owner_device,o.owner_inode)
    = (p_installation,p_boot,p_root_dev,p_root_ino,p_device,p_inode);
    IF NOT FOUND THEN RETURN false; END IF;
    DELETE FROM history.message_frame_lanes l WHERE l.owner_id=p_owner;
    RETURN true;
END;
$$;

CREATE FUNCTION history.message_frame_pending(p_chat uuid, p_viewer uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (SELECT FROM history.message_frame_lanes
        WHERE chat_id=p_chat AND (p_viewer IS NULL OR viewer_id=p_viewer));
$$;

CREATE FUNCTION history.require_message_frame_quiescent(p_chat uuid, p_message uuid, p_viewer uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE active boolean;
BEGIN
    SELECT enabled INTO STRICT active FROM history.message_frame_gate WHERE singleton FOR SHARE NOWAIT;
    IF NOT active THEN RETURN; END IF;
    IF current_setting('transaction_isolation') <> 'read committed'
        OR (p_chat IS NOT NULL AND NOT pg_try_advisory_xact_lock(139, hashtext(p_chat::text))) THEN
        RAISE EXCEPTION 'message frame fence unavailable' USING ERRCODE = 'lock_not_available';
    END IF;
    -- A later statement at READ COMMITTED sees all grants committed by a
    -- previous shared locker. A null chat is used only with a table-wide
    -- TRUNCATE lock which excludes the projection query.
    IF EXISTS (SELECT FROM history.message_frame_lanes l WHERE l.chat_id IS NOT NULL
        AND (p_chat IS NULL OR l.chat_id=p_chat)
        AND (p_message IS NULL OR l.message_id=p_message)
        AND (p_viewer IS NULL OR l.viewer_id=p_viewer)) THEN
        RAISE EXCEPTION 'message frame handoff is pending' USING ERRCODE = 'lock_not_available';
    END IF;
END;
$$;

CREATE FUNCTION history.guard_message_frame_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF TG_OP='TRUNCATE' THEN
        PERFORM history.require_message_frame_quiescent(NULL,NULL,NULL);
        RETURN NULL;
    END IF;
    IF TG_TABLE_NAME='message_mutation_events' THEN
        PERFORM history.require_message_frame_quiescent(NEW.chat_id,NEW.message_id,NEW.viewer_id);
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME='messages' THEN
        PERFORM history.require_message_frame_quiescent(OLD.chat_id,OLD.id,NULL);
    ELSIF TG_TABLE_NAME='chats' THEN
        IF TG_OP='UPDATE' THEN
            -- v12 versions the chat row on membership changes even when
            -- every projection field is unchanged. Keep that row version;
            -- the membership triggers guard the actual recipient change.
            IF (NEW.id,NEW.type,NEW.group_kind,NEW.group_closed_at)
                IS NOT DISTINCT FROM (OLD.id,OLD.type,OLD.group_kind,OLD.group_closed_at) THEN
                RETURN NEW;
            END IF;
        END IF;
        PERFORM history.require_message_frame_quiescent(OLD.id,NULL,NULL);
    ELSE
        PERFORM history.require_message_frame_quiescent(OLD.chat_id,NULL,OLD.user_id);
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER message_frame_mutation_guard BEFORE INSERT ON history.message_mutation_events
    FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_message_guard BEFORE UPDATE OR DELETE ON history.messages
    FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_chat_guard BEFORE DELETE OR UPDATE OF id,type,group_kind,group_closed_at ON history.chats
    FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_legacy_member_guard BEFORE DELETE OR UPDATE OF chat_id,user_id ON history.chat_members
    FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_member_guard BEFORE DELETE OR UPDATE OF chat_id,user_id,current_membership_id ON history.group_member_state
    FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_period_guard BEFORE DELETE OR UPDATE OF chat_id,user_id,membership_id,joined_after_seq,left_through_seq
    ON history.group_membership_periods FOR EACH ROW EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_truncate_messages BEFORE TRUNCATE ON history.messages
    FOR EACH STATEMENT EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_truncate_chats BEFORE TRUNCATE ON history.chats
    FOR EACH STATEMENT EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_truncate_members BEFORE TRUNCATE ON history.chat_members
    FOR EACH STATEMENT EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_truncate_group_members BEFORE TRUNCATE ON history.group_member_state
    FOR EACH STATEMENT EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_truncate_periods BEFORE TRUNCATE ON history.group_membership_periods
    FOR EACH STATEMENT EXECUTE FUNCTION history.guard_message_frame_change();
CREATE TRIGGER message_frame_truncate_mutations BEFORE TRUNCATE ON history.message_mutation_events
    FOR EACH STATEMENT EXECUTE FUNCTION history.guard_message_frame_change();


-- Only History admission takes these locks. They conflict with trigger DDL,
-- not ordinary reads or writes. The transaction ends before socket I/O.
CREATE FUNCTION history.lock_message_frame_schema() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    LOCK TABLE history.message_frame_gate, history.message_frame_owners, history.message_frame_lanes,
        history.chats, history.chat_members, history.group_member_state,
        history.group_membership_periods, history.messages, history.message_mutation_events
        IN ROW EXCLUSIVE MODE NOWAIT;
    PERFORM FROM history.message_frame_gate WHERE singleton AND enabled FOR SHARE NOWAIT;
    RETURN FOUND;
END;
$$;

CREATE FUNCTION history.message_frame_owner_ready(
    p_owner uuid, p_installation uuid, p_boot uuid, p_root_dev bigint, p_root_ino bigint,
    p_device bigint, p_inode bigint, p_hash bytea
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT EXISTS (SELECT FROM history.message_frame_gate WHERE singleton AND enabled)
    AND EXISTS (
        SELECT FROM history.message_frame_owners o
        WHERE o.owner_id=p_owner AND NOT o.retired AND o.capability_hash=p_hash
          AND (o.installation_id,o.boot_id,o.root_device,o.root_inode)
              = (p_installation,p_boot,p_root_dev,p_root_ino)
          AND ((p_device IS NULL AND p_inode IS NULL)
              OR (o.owner_device,o.owner_inode)=(p_device,p_inode))
    );
$$;

REVOKE ALL ON history.message_frame_gate,history.message_frame_owners,history.message_frame_lanes FROM PUBLIC;
REVOKE ALL ON FUNCTION history.message_frame_enabled(),
    history.register_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea),
    history.open_message_frame(uuid,bytea,smallint,bigint,uuid,uuid,uuid),
    history.close_message_frame(uuid,bytea,smallint,bigint),
    history.active_message_frame_owners(uuid),
    history.retire_message_frame_owner(uuid,uuid,uuid,bigint,bigint,bigint,bigint),
    history.lock_message_frame_schema(),
    history.message_frame_owner_ready(uuid,uuid,uuid,bigint,bigint,bigint,bigint,bytea),
    history.keep_message_frame_gate(),history.message_frame_pending(uuid,uuid),history.require_message_frame_quiescent(uuid,uuid,uuid),history.guard_message_frame_change() FROM PUBLIC;
COMMIT;
