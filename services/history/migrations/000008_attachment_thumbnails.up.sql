BEGIN;
ALTER TABLE history.attachments
    ADD COLUMN thumbnail_type text,
    ADD COLUMN thumbnail_data bytea,
    ADD CONSTRAINT attachments_thumbnail_valid CHECK (
        (thumbnail_type IS NULL AND thumbnail_data IS NULL) OR
        (thumbnail_type IS NOT NULL AND thumbnail_data IS NOT NULL
            AND thumbnail_type IN ('image/jpeg', 'image/png')
            AND octet_length(thumbnail_data) BETWEEN 1 AND 49152
            AND content_type IN ('image/jpeg', 'image/png', 'image/webp')
            AND state IN ('ready', 'deleting'))
    );
COMMIT;
