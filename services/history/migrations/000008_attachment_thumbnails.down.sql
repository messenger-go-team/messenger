BEGIN;
-- These are derived, optional thumbnails. Original files and messages are untouched.
DROP TRIGGER attachments_thumbnail_quota ON history.attachments;
DROP FUNCTION history.guard_legacy_attachment_reservation();
DROP INDEX history.attachments_thumbnail_present;
ALTER TABLE history.attachments
    DROP CONSTRAINT attachments_thumbnail_valid,
    DROP COLUMN thumbnail_type,
    DROP COLUMN thumbnail_data;
COMMIT;
