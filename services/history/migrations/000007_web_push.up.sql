BEGIN;
CREATE TABLE history.push_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL,
    session_id UUID NOT NULL,
    endpoint TEXT NOT NULL UNIQUE CHECK (octet_length(endpoint) BETWEEN 1 AND 2048),
    auth_secret TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX push_subscriptions_owner_idx ON history.push_subscriptions(user_id, session_id);

CREATE TABLE history.push_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subscription_id UUID NOT NULL REFERENCES history.push_subscriptions(id) ON DELETE CASCADE,
    message_id UUID NOT NULL REFERENCES history.messages(id) ON DELETE CASCADE,
    later_id UUID REFERENCES history.later_entries(id) ON DELETE CASCADE,
    schedule_version TIMESTAMPTZ,
    due_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    next_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    CHECK ((later_id IS NULL) = (schedule_version IS NULL))
);
CREATE UNIQUE INDEX push_message_once ON history.push_outbox(subscription_id,message_id) WHERE later_id IS NULL;
CREATE UNIQUE INDEX push_reminder_once ON history.push_outbox(subscription_id,later_id,schedule_version) WHERE later_id IS NOT NULL;
CREATE INDEX push_pending_idx ON history.push_outbox(next_at,id) WHERE next_at IS NOT NULL;
CREATE INDEX push_expiry_idx ON history.push_outbox(expires_at);
CREATE INDEX push_source_idx ON history.push_outbox(message_id);
CREATE INDEX push_later_idx ON history.push_outbox(later_id);
CREATE INDEX later_due_idx ON history.later_entries(due_at) WHERE state='active' AND due_at IS NOT NULL;
COMMIT;
