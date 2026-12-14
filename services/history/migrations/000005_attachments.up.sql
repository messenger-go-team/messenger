BEGIN;
CREATE TABLE history.attachments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    object_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    chat_id uuid NOT NULL REFERENCES history.chats(id),
    uploader_id uuid NOT NULL,
    filename text NOT NULL CHECK (octet_length(filename) BETWEEN 1 AND 255),
    content_type text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
    reserved_bytes bigint NOT NULL CHECK (reserved_bytes >= 0),
    state text NOT NULL CHECK (state IN ('uploading', 'ready', 'deleting')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz,
    message_id uuid REFERENCES history.messages(id),
    position integer,
    CHECK ((state = 'uploading' AND expires_at IS NULL AND message_id IS NULL AND position IS NULL) OR
           (state = 'deleting' AND message_id IS NULL AND position IS NULL) OR
           (state = 'ready' AND expires_at IS NOT NULL AND reserved_bytes = 0 AND
            ((message_id IS NULL AND position IS NULL) OR (message_id IS NOT NULL AND position >= 0))))
);
CREATE UNIQUE INDEX attachments_message_position ON history.attachments(message_id, position) WHERE message_id IS NOT NULL;
-- Ordering by effective eligibility supports bounded keyset cleanup scans.
CREATE INDEX attachments_cleanup_cursor ON history.attachments
    ((CASE WHEN state = 'ready' THEN expires_at ELSE created_at END), id)
    WHERE message_id IS NULL;
COMMIT;
