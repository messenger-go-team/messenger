BEGIN;
-- Each login has its own identity. A refresh successor inherits the same
-- identity; older binaries can still insert a refresh token using the default.
ALTER TABLE auth.refresh_tokens ADD COLUMN session_id UUID NOT NULL DEFAULT gen_random_uuid();
CREATE INDEX refresh_tokens_live_session_idx ON auth.refresh_tokens (user_id, session_id) WHERE revoked_at IS NULL;
COMMIT;
