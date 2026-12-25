package postgres

import (
	"context"
	"database/sql"

	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

var _ auth.PrivacyRepository = (*Repository)(nil)

func (r *Repository) IncomingMessageMode(ctx context.Context, owner string) (auth.IncomingMessageMode, error) {
	var enabled bool
	var mode sql.NullString
	err := r.db.QueryRowContext(ctx, `SELECT g.enabled, u.incoming_message_mode
 FROM auth.dm_policy_activation g LEFT JOIN auth.users u ON u.id=$1 WHERE g.singleton`, owner).Scan(&enabled, &mode)
	if err != nil {
		return "", auth.ErrPolicyUnavailable
	}
	if !mode.Valid {
		return "", auth.ErrInvalidIdentity
	}
	if !enabled {
		return "", auth.ErrPolicyUnavailable
	}
	return auth.IncomingMessageMode(mode.String), nil
}

func (r *Repository) SetIncomingMessageMode(ctx context.Context, owner string, mode auth.IncomingMessageMode) (auth.IncomingMessageMode, error) {
	tx, enabled, err := r.beginContactWriter(ctx, owner)
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if !enabled {
		return "", auth.ErrPolicyUnavailable
	}
	_, err = tx.ExecContext(ctx, `UPDATE auth.users SET incoming_message_mode=$2
 WHERE id=$1 AND incoming_message_mode IS DISTINCT FROM $2`, owner, mode)
	if err != nil {
		return "", auth.ErrPolicyUnavailable
	}
	var current auth.IncomingMessageMode
	if err := tx.QueryRowContext(ctx, `SELECT incoming_message_mode FROM auth.users WHERE id=$1`, owner).Scan(&current); err != nil {
		return "", auth.ErrPolicyUnavailable
	}
	if err := tx.Commit(); err != nil {
		return "", auth.ErrPolicyUnavailable
	}
	return current, nil
}

func (r *Repository) DirectMessageSnapshot(ctx context.Context, sender, recipient string) (auth.PolicySnapshot, error) {
	var snapshot auth.PolicySnapshot
	// This is one statement: the mode, directed membership and revision come
	// from a single PostgreSQL snapshot even when another device is writing.
	err := r.db.QueryRowContext(ctx, `SELECT g.enabled, a.id IS NOT NULL AND b.id IS NOT NULL,
 COALESCE(b.incoming_message_mode, ''), COALESCE(c.origin, ''), COALESCE(v.revision, 0)
 FROM auth.dm_policy_activation g
 LEFT JOIN auth.users a ON a.id=$1
 LEFT JOIN auth.users b ON b.id=$2
 LEFT JOIN auth.contacts c ON c.user_id=b.id AND c.contact_id=a.id
 LEFT JOIN auth.contact_revisions v ON v.user_id=b.id AND v.contact_id=a.id
 WHERE g.singleton`, sender, recipient).Scan(&snapshot.Enabled, &snapshot.AccountsExist, &snapshot.Mode, &snapshot.Origin, &snapshot.Revision)
	if err != nil {
		return auth.PolicySnapshot{}, auth.ErrPolicyUnavailable
	}
	return snapshot, nil
}

// The common activation lock is retained until commit. The owner row lock
// precedes the modifying statement, so a waiter sees preceding committed
// contact changes. No stale admission may acknowledge a DELETE of no row.
func (r *Repository) beginContactWriter(ctx context.Context, owner string) (*sql.Tx, bool, error) {
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, false, auth.ErrPolicyUnavailable
	}
	var active sql.NullBool
	if _, err := tx.ExecContext(ctx, "SET LOCAL synchronous_commit=on"); err == nil {
		err = tx.QueryRowContext(ctx, "SELECT auth.lock_dm_contact_writer($1)", owner).Scan(&active)
		if err == nil {
			if active.Valid {
				return tx, active.Bool, nil
			}
			_ = tx.Rollback()
			return nil, false, auth.ErrInvalidIdentity
		}
	}
	_ = tx.Rollback()
	return nil, false, auth.ErrPolicyUnavailable
}

func bumpContactRevision(ctx context.Context, tx *sql.Tx, owner, contact string) error {
	// Deleting an absent contact for an existing other user still advances
	// the marker. Self and unknown-account DELETE cannot have a live hint.
	_, err := tx.ExecContext(ctx, `INSERT INTO auth.contact_revisions AS revisions(user_id,contact_id,revision)
 SELECT $1::uuid,id,1 FROM auth.users WHERE id=$2::uuid AND $1::uuid<>$2::uuid
 ON CONFLICT (user_id,contact_id) DO UPDATE SET revision=revisions.revision+1`, owner, contact)
	if err != nil {
		return auth.ErrPolicyUnavailable
	}
	return nil
}
