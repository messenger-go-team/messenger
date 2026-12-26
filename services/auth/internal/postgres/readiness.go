package postgres

import (
	"context"
	"errors"
)

// CheckReady uses the service connection role. The zero-row SELECT checks the
// required tables, columns and read access without fetching credential data.
// Write privileges are checked individually: a comma-separated privilege list
// in has_table_privilege would accept ANY listed privilege, not all of them.
func (r *Repository) CheckReady(ctx context.Context) error {
	_, err := r.db.ExecContext(ctx, `SELECT
  u.id, u.username, u.username_normalized, u.password_hash, u.created_at, u.incoming_message_mode,
  rt.id, rt.user_id, rt.token_hash, rt.expires_at, rt.revoked_at, rt.session_id,
  c.user_id, c.contact_id, c.origin, a.user_id, a.version, a.content_type, a.content, cr.user_id, cr.contact_id, cr.revision
 FROM auth.users AS u CROSS JOIN auth.refresh_tokens AS rt CROSS JOIN auth.contacts AS c
 CROSS JOIN auth.user_avatars AS a CROSS JOIN auth.contact_revisions AS cr LIMIT 0`)
	if err != nil {
		return errors.New("auth schema is not accessible")
	}
	var enabled bool
	if err := r.db.QueryRowContext(ctx, `SELECT enabled FROM auth.dm_policy_activation WHERE singleton`).Scan(&enabled); err != nil {
		return errors.New("DM policy gate is not accessible")
	}
	var allowed bool
	err = r.db.QueryRowContext(ctx, `SELECT
  has_table_privilege(current_user, 'auth.users', 'INSERT') AND
  has_column_privilege(current_user, 'auth.users', 'incoming_message_mode', 'UPDATE') AND
  has_table_privilege(current_user, 'auth.contact_revisions', 'INSERT') AND
  has_column_privilege(current_user, 'auth.contact_revisions', 'revision', 'UPDATE') AND
  has_function_privilege(current_user, 'auth.lock_dm_contact_writer(uuid)', 'EXECUTE') AND
  EXISTS (SELECT FROM pg_trigger
    WHERE tgrelid='auth.contacts'::regclass AND tgname='contacts_dm_writer'
    AND tgenabled IN ('O','A')) AND
  EXISTS (SELECT FROM pg_trigger
    WHERE tgrelid='auth.contacts'::regclass AND tgname='contacts_dm_cascade_guard'
    AND tgenabled IN ('O','A')) AND
  has_table_privilege(current_user, 'auth.refresh_tokens', 'INSERT') AND
  has_table_privilege(current_user, 'auth.refresh_tokens', 'UPDATE') AND
  has_table_privilege(current_user, 'auth.contacts', 'INSERT') AND
  has_table_privilege(current_user, 'auth.contacts', 'DELETE') AND
  has_column_privilege(current_user, 'auth.contacts', 'origin', 'UPDATE') AND
  has_table_privilege(current_user, 'auth.user_avatars', 'INSERT') AND
  has_table_privilege(current_user, 'auth.user_avatars', 'DELETE') AND
  has_column_privilege(current_user, 'auth.user_avatars', 'version', 'UPDATE') AND
  has_column_privilege(current_user, 'auth.user_avatars', 'content_type', 'UPDATE') AND
  has_column_privilege(current_user, 'auth.user_avatars', 'content', 'UPDATE')`).Scan(&allowed)
	if err != nil || !allowed {
		return errors.New("auth write privileges are not available")
	}
	return nil
}
