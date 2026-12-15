BEGIN;
DROP TABLE history.push_outbox;
DROP TABLE history.push_subscriptions;
DROP INDEX history.later_due_idx;
COMMIT;
