package postgres

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"

	"github.com/messenger-go-team/messenger/services/history/internal/groups"
)

// A resolution does not confer membership. Read the token and current role
// in the same statement snapshot, including the permanent group closure.
func (r *Repository) ResolveGroupLink(ctx context.Context, user string, token []byte) (groups.LinkResolution, error) {
	digest := sha256.Sum256(token)
	var result groups.LinkResolution
	err := r.DB.QueryRowContext(ctx, `SELECT c.id,c.group_kind,c.title,COALESCE(m.role,'reader')
		FROM history.group_links l
		JOIN history.chats c ON c.id=l.chat_id
		LEFT JOIN history.group_member_state m ON m.chat_id=c.id AND m.user_id=$1
			AND m.current_membership_id IS NOT NULL
		WHERE l.token_digest=$2 AND c.group_kind='open' AND c.group_closed_at IS NULL
		  AND EXISTS (SELECT FROM history.group_member_state owner
			WHERE owner.chat_id=c.id AND owner.role='owner')`, user, digest[:]).
		Scan(&result.ID, &result.Type, &result.Title, &result.Viewer)
	if errors.Is(err, sql.ErrNoRows) {
		err = groups.ErrNotFound
	}
	return result, err
}

func lockLinkOwner(ctx context.Context, tx *sql.Tx, user, chat string) error {
	kind, closed, err := lockGroup(ctx, tx, chat)
	if err != nil {
		return err
	}
	if closed {
		return groups.ErrNotFound
	}
	role, err := activeGroupRole(ctx, tx, chat, user)
	if err != nil {
		return err
	}
	switch role {
	case "":
		return groups.ErrNotFound
	case "owner":
	default:
		return groups.ErrOwnerRequired
	}
	if kind != "open" {
		return groups.ErrTypeConflict
	}
	return nil
}

func readGroupLink(ctx context.Context, tx *sql.Tx, chat string) ([]byte, string, error) {
	var token []byte
	var revision string
	err := tx.QueryRowContext(ctx, `SELECT token,revision FROM history.group_links WHERE chat_id=$1`, chat).Scan(&token, &revision)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return token, revision, err
}

func linkState(token []byte, revision string) groups.LinkState {
	if token == nil {
		return groups.LinkState{}
	}
	return groups.LinkState{Link: &groups.Link{
		URL: "/app/#/g/" + base64.RawURLEncoding.EncodeToString(token), Revision: revision,
	}}
}

func (r *Repository) GetGroupLink(ctx context.Context, user, chat string) (groups.LinkState, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return groups.LinkState{}, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockLinkOwner(ctx, tx, user, chat); err != nil {
		return groups.LinkState{}, err
	}
	token, revision, err := readGroupLink(ctx, tx, chat)
	if err != nil {
		return groups.LinkState{}, err
	}
	if err := tx.Commit(); err != nil {
		return groups.LinkState{}, err
	}
	return linkState(token, revision), nil
}

func (r *Repository) RotateGroupLink(ctx context.Context, user, chat string, expected *string) (groups.LinkState, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return groups.LinkState{}, err
	}
	defer func() { _ = tx.Rollback() }()
	if err := lockLinkOwner(ctx, tx, user, chat); err != nil {
		return groups.LinkState{}, err
	}
	previous, revision, err := readGroupLink(ctx, tx, chat)
	if err != nil {
		return groups.LinkState{}, err
	}
	if (expected == nil && previous != nil) || (expected != nil && (previous == nil || *expected != revision)) {
		return groups.LinkState{}, groups.ErrLinkRevision
	}
	token := make([]byte, groups.LinkTokenBytes)
	if _, err := rand.Read(token); err != nil {
		return groups.LinkState{}, err
	}
	// A replacement must not leave the old token valid even on RNG collision.
	if bytes.Equal(previous, token) {
		return groups.LinkState{}, errors.New("group link randomness collision")
	}
	err = tx.QueryRowContext(ctx, `INSERT INTO history.group_links (chat_id,token)
		VALUES ($1,$2) ON CONFLICT (chat_id) DO UPDATE SET token=EXCLUDED.token,revision=EXCLUDED.revision
		RETURNING revision`, chat, token).Scan(&revision)
	if err != nil {
		return groups.LinkState{}, err
	}
	if expected != nil && revision == *expected {
		return groups.LinkState{}, errors.New("group link revision collision")
	}
	if err := tx.Commit(); err != nil {
		return groups.LinkState{}, err
	}
	return linkState(token, revision), nil
}

func (r *Repository) JoinGroupLink(ctx context.Context, user, chat, key string, token []byte) (groups.Item, bool, error) {
	tx, err := r.DB.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return groups.Item{}, false, err
	}
	defer func() { _ = tx.Rollback() }()
	kind, closed, err := lockGroup(ctx, tx, chat)
	if err != nil {
		return groups.Item{}, false, err
	}
	if closed || kind != "open" {
		return groups.Item{}, false, groups.ErrNotFound
	}
	// Check the currently valid token before even looking up an accepted key.
	// All membership/closure/link writes take the chat lock first.
	digest := sha256.Sum256(token)
	var valid bool
	err = tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT FROM history.group_links WHERE chat_id=$1 AND token_digest=$2)`, chat, digest[:]).Scan(&valid)
	if err != nil {
		return groups.Item{}, false, err
	}
	if !valid {
		return groups.Item{}, false, groups.ErrNotFound
	}
	var current, accepted sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT current_membership_id FROM history.group_member_state
		WHERE chat_id=$1 AND user_id=$2`, chat, user).Scan(&current)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return groups.Item{}, false, err
	}
	err = tx.QueryRowContext(ctx, `SELECT membership_id FROM history.group_join_commands
		WHERE chat_id=$1 AND user_id=$2 AND command_key=$3`, chat, user, key).Scan(&accepted)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return groups.Item{}, false, err
	}
	created := false
	if accepted.Valid {
		if !current.Valid || accepted.String != current.String {
			return groups.Item{}, false, groups.ErrJoinStale
		}
	} else {
		if !current.Valid {
			err = tx.QueryRowContext(ctx, `SELECT history.start_group_membership($1,$2,'member')`,
				chat, user).Scan(&current)
			if err != nil {
				return groups.Item{}, false, err
			}
			created = true
		}
		if !current.Valid {
			return groups.Item{}, false, groups.ErrNotFound
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO history.group_join_commands (chat_id,user_id,command_key,membership_id)
			VALUES ($1,$2,$3,$4)`, chat, user, key, current.String); err != nil {
			return groups.Item{}, false, err
		}
	}
	items, err := listGroups(ctx, tx, user, &chat)
	if err != nil {
		return groups.Item{}, false, err
	}
	if len(items) != 1 || items[0].MembershipID != current.String {
		return groups.Item{}, false, errors.New("group join result unavailable")
	}
	if err := tx.Commit(); err != nil {
		return groups.Item{}, false, err
	}
	return items[0], created, nil
}

// GroupLinksReady uses the runtime connection and does not read tokens or
// modify data. Only HTTP readiness depends on the new endpoints.
func (r *Repository) GroupLinksReady(ctx context.Context) error {
	for _, query := range []string{
		`SELECT chat_id,token,token_digest,revision FROM history.group_links LIMIT 0`,
		`SELECT chat_id,user_id,command_key,membership_id FROM history.group_join_commands LIMIT 0`,
	} {
		rows, err := r.DB.QueryContext(ctx, query)
		if err != nil {
			return err
		}
		if err := rows.Close(); err != nil {
			return err
		}
	}
	var allowed bool
	err := r.DB.QueryRowContext(ctx, `SELECT
		has_table_privilege('history.group_links','SELECT')
		AND has_table_privilege('history.group_links','INSERT')
		AND has_column_privilege('history.group_links','token','UPDATE')
		AND has_column_privilege('history.group_links','revision','UPDATE')
		AND has_table_privilege('history.group_join_commands','SELECT')
		AND has_table_privilege('history.group_join_commands','INSERT')`).Scan(&allowed)
	if err != nil {
		return err
	}
	if !allowed {
		return errors.New("group link storage permissions unavailable")
	}
	return nil
}
