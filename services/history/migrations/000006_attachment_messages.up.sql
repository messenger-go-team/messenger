BEGIN;
-- SaveMessage requires attachments when the body is empty and links them in
-- the same transaction. The per-row length check also permits that state.
ALTER TABLE history.messages DROP CONSTRAINT messages_body_length_chk,
    ADD CONSTRAINT messages_body_length_chk CHECK (char_length(body) <= 4096);
COMMIT;
