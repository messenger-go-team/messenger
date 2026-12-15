package push

import (
	"context"
	"database/sql"
	"errors"
)

// CheckReady checks the same PostgreSQL role and schema used by message
// enqueueing, subscription requests, and the worker. It reads no row data.
func CheckReady(ctx context.Context, db *sql.DB) error {
	_, err := db.ExecContext(ctx, `SELECT
 s.id,s.user_id,s.session_id,s.endpoint,s.auth_secret,s.p256dh,s.created_at,
 o.id,o.subscription_id,o.message_id,o.later_id,o.schedule_version,o.due_at,o.expires_at,o.next_at,o.attempts
 FROM history.push_subscriptions s CROSS JOIN history.push_outbox o LIMIT 0`)
	if err != nil {
		return errors.New("push schema is not accessible")
	}
	var allowed bool
	err = db.QueryRowContext(ctx, `SELECT bool_and(has_table_privilege(t,p))
 FROM unnest(ARRAY['history.push_subscriptions','history.push_outbox']) t
 CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p`).Scan(&allowed)
	if err != nil || !allowed {
		return errors.New("push privileges are not available")
	}
	return nil
}
