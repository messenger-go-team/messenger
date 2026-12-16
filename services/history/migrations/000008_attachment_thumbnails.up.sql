BEGIN;
ALTER TABLE history.attachments
    ADD COLUMN thumbnail_type text,
    ADD COLUMN thumbnail_data bytea,
    ADD CONSTRAINT attachments_thumbnail_valid CHECK (
        (thumbnail_type IS NULL AND thumbnail_data IS NULL) OR
        (thumbnail_type IS NOT NULL AND thumbnail_data IS NOT NULL
            AND thumbnail_type IN ('image/jpeg', 'image/png')
            AND octet_length(thumbnail_data) BETWEEN 1 AND 49152
            AND octet_length(thumbnail_data) < size_bytes
            AND content_type IN ('image/jpeg', 'image/png', 'image/webp')
            AND state IN ('ready', 'deleting'))
    );
-- Rollback of a service image, including recovery after a failed deploy,
-- deliberately keeps the schema and any durable derivatives. The legacy
-- upload reservation counts only original bytes, so it must stop admitting
-- new writes while any derivatives remain. Reads and already reserved
-- uploads are unaffected. Quota-aware History opts in per transaction.
CREATE INDEX attachments_thumbnail_present ON history.attachments (id)
    WHERE thumbnail_data IS NOT NULL;

CREATE FUNCTION history.guard_legacy_attachment_reservation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, history
AS $$
BEGIN
    IF NEW.state <> 'uploading'
       OR current_setting('messenger.attachment_quota_version', true) = '8' THEN
        RETURN NEW;
    END IF;
    IF EXISTS (SELECT 1 FROM history.attachments WHERE thumbnail_data IS NOT NULL) THEN
        RAISE EXCEPTION 'new attachment uploads require thumbnail-aware quota accounting'
            USING ERRCODE = 'check_violation', CONSTRAINT = 'attachments_thumbnail_quota';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER attachments_thumbnail_quota
    BEFORE INSERT ON history.attachments
    FOR EACH ROW EXECUTE FUNCTION history.guard_legacy_attachment_reservation();
COMMIT;
