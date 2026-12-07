BEGIN;

CREATE TABLE auth.user_avatars (
    user_id UUID PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
    version UUID NOT NULL DEFAULT gen_random_uuid(),
    content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
    content BYTEA NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 2097152)
);

COMMIT;
