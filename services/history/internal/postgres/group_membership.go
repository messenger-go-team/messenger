package postgres

import (
	"context"
	"database/sql"
	"errors"

	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

// GroupMembers uses one statement snapshot for the viewer's eligibility and
// every active period returned. Profile enrichment does not choose membership.
func (r *Repository) GroupMembers(ctx context.Context, viewer, chat string) ([]groups.MemberPeriod, error) {
	rows, err := r.DB.QueryContext(ctx, `SELECT p.user_id,p.current_membership_id,p.role
	  FROM history.chats c
	  JOIN history.group_member_state mine ON mine.chat_id=c.id AND mine.user_id=$1
	  JOIN history.group_member_state p ON p.chat_id=c.id AND p.current_membership_id IS NOT NULL
	  WHERE c.id=$2 AND c.group_kind IS NOT NULL AND c.group_closed_at IS NULL AND mine.current_membership_id IS NOT NULL
	  ORDER BY p.user_id`, viewer, chat)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var periods []groups.MemberPeriod
	for rows.Next() {
		var p groups.MemberPeriod
		if err := rows.Scan(&p.UserID, &p.MembershipID, &p.Role); err != nil {
			return nil, err
		}
		periods = append(periods, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(periods) == 0 {
		return nil, groups.ErrNotFound
	}
	return periods, nil
}

// Membership writers acquire the same chat row lock as the sequence allocator.
// Read role/key/period in a later statement at READ COMMITTED, not in the lock
// statement's potentially older snapshot.
func lockGroup(ctx context.Context, tx *sql.Tx, chat string) (kind string, closed bool, err error) {
	err = tx.QueryRowContext(ctx, `SELECT group_kind,group_closed_at IS NOT NULL FROM history.chats
	  WHERE id=$1 AND group_kind IS NOT NULL FOR UPDATE`, chat).Scan(&kind, &closed)
	if errors.Is(err, sql.ErrNoRows) {
		err = groups.ErrNotFound
	}
	return
}

func activeGroupRole(ctx context.Context, tx *sql.Tx, chat, viewer string) (role string, err error) {
	err = tx.QueryRowContext(ctx, `SELECT role FROM history.group_member_state
	  WHERE chat_id=$1 AND user_id=$2 AND current_membership_id IS NOT NULL`, chat, viewer).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return
}

func acceptedClosedInvite(ctx context.Context, tx *sql.Tx, viewer, chat, key, username string) (bool, error) {
	kind, closed, err := lockGroup(ctx, tx, chat)
	if err != nil {
		return false, err
	}
	if closed {
		return false, groups.ErrNotFound
	}
	role, err := activeGroupRole(ctx, tx, chat, viewer)
	if err != nil {
		return false, err
	}
	switch role {
	case "":
		return false, groups.ErrNotFound
	case "owner":
	default:
		return false, groups.ErrOwnerRequired
	}
	if kind != "closed" {
		return false, groups.ErrTypeConflict
	}
	var accepted string
	err = tx.QueryRowContext(ctx, `SELECT username FROM history.group_invite_commands
	  WHERE chat_id=$1 AND inviter_id=$2 AND command_key=$3`, chat, viewer, key).Scan(&accepted)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if accepted != username {
		return false, groups.ErrKeyConflict
	}
	return true, nil
}

func (r *Repository) AddClosedGroupMember(ctx context.Context, viewer, chat, key, username string, resolve groups.ResolveUsername) error {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return err
	}
	done, err := acceptedClosedInvite(ctx, tx, viewer, chat, key, username)
	_ = tx.Rollback()
	if err != nil || done {
		return err
	}

	// Do not retain a DB connection or chat lock during remote lookup.
	// Recheck authorization and replay even if Auth fails: another request
	// might have accepted this key while this lookup was underway.
	target, resolveErr := resolve(ctx, username)
	tx, err = r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	done, err = acceptedClosedInvite(ctx, tx, viewer, chat, key, username)
	if err != nil || done {
		return err
	}
	if resolveErr != nil {
		return resolveErr
	}
	var period string
	if err := tx.QueryRowContext(ctx, `SELECT history.start_group_membership($1,$2,'member')`,
		chat, target).Scan(&period); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO history.group_invite_commands
	  (chat_id,inviter_id,command_key,username) VALUES ($1,$2,$3,$4)`, chat, viewer, key, username); err != nil {
		return err
	}
	return tx.Commit()
}

func (r *Repository) EndGroupMembership(ctx context.Context, viewer, chat, membership string) error {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, _, err := lockGroup(ctx, tx, chat); err != nil {
		return err
	}
	role, err := activeGroupRole(ctx, tx, chat, viewer)
	if err != nil {
		return err
	}
	var target string
	var ended bool
	err = tx.QueryRowContext(ctx, `SELECT user_id,left_through_seq IS NOT NULL
	  FROM history.group_membership_periods WHERE chat_id=$1 AND membership_id=$2`, chat, membership).Scan(&target, &ended)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if target != viewer {
		switch role {
		case "":
			return groups.ErrNotFound
		case "owner":
			if errors.Is(err, sql.ErrNoRows) {
				return groups.ErrNotFound
			}
		default:
			return groups.ErrOwnerRequired
		}
	}
	if ended {
		return nil
	}
	// The v12 storage function closes the period and atomically promotes the
	// next owner or marks the group closed. A former owner can replay only
	// their own ended period; the authorization above is not skipped.
	var endedNow bool
	if err := tx.QueryRowContext(ctx, `SELECT history.end_group_membership($1,$2,$3)`,
		chat, target, membership).Scan(&endedNow); err != nil {
		return err
	}
	if !endedNow {
		return groups.ErrNotFound
	}
	return tx.Commit()
}
