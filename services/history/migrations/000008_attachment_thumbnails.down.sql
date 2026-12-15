BEGIN;
-- These are derived, optional thumbnails. Original files and messages are untouched.
ALTER TABLE history.attachments
    DROP CONSTRAINT attachments_thumbnail_valid,
    DROP COLUMN thumbnail_type,
    DROP COLUMN thumbnail_data;
COMMIT;
