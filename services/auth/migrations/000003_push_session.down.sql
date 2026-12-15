BEGIN;
ALTER TABLE auth.refresh_tokens DROP COLUMN session_id;
COMMIT;
