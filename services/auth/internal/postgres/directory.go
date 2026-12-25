package postgres

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

var _ auth.DirectoryRepository = (*Repository)(nil)

func (r *Repository) GetUser(ctx context.Context, id string) (auth.User, error) {
	var user auth.User
	err := r.db.QueryRowContext(ctx, `SELECT u.id, u.username, u.created_at, a.version FROM auth.users u
 LEFT JOIN auth.user_avatars a ON a.user_id=u.id WHERE u.id=$1`, id).Scan(&user.ID, &user.Username, &user.CreatedAt, &user.AvatarVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return auth.User{}, auth.ErrUserNotFound
	}
	if err != nil {
		return auth.User{}, errors.New("read user profile failed")
	}
	return user, nil
}

func (r *Repository) GetUserByUsername(ctx context.Context, normalized string) (auth.UserSummary, error) {
	var user auth.UserSummary
	err := r.db.QueryRowContext(ctx, `SELECT id,username FROM auth.users WHERE username_normalized=$1`,
		normalized).Scan(&user.ID, &user.Username)
	if errors.Is(err, sql.ErrNoRows) {
		return auth.UserSummary{}, auth.ErrUserNotFound
	}
	if err != nil {
		return auth.UserSummary{}, errors.New("read exact username failed")
	}
	return user, nil
}

func (r *Repository) SearchUsers(ctx context.Context, prefix string) ([]auth.UserSummary, error) {
	// '_' is valid in a username and must be literal, not a LIKE wildcard.
	pattern := strings.ReplaceAll(prefix, "_", "!_") + "%"
	rows, err := r.db.QueryContext(ctx, `SELECT u.id,u.username,a.version FROM auth.users u
 LEFT JOIN auth.user_avatars a ON a.user_id=u.id
 WHERE u.username_normalized LIKE $1 ESCAPE '!'
 ORDER BY u.username_normalized COLLATE "C" LIMIT 20`, pattern)
	if err != nil {
		return nil, errors.New("search users failed")
	}
	return readSummaries(rows)
}
func (r *Repository) ListContacts(ctx context.Context, owner string) ([]auth.Contact, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT u.id,u.username,a.version,c.origin FROM auth.contacts c
 JOIN auth.users u ON u.id=c.contact_id
 LEFT JOIN auth.user_avatars a ON a.user_id=u.id WHERE c.user_id=$1
 ORDER BY u.username_normalized COLLATE "C"`, owner)
	if err != nil {
		return nil, errors.New("list contacts failed")
	}
	defer func() { _ = rows.Close() }()
	contacts := make([]auth.Contact, 0)
	for rows.Next() {
		var contact auth.Contact
		if err := rows.Scan(&contact.ID, &contact.Username, &contact.AvatarVersion, &contact.Origin); err != nil {
			return nil, errors.New("list contacts failed")
		}
		contacts = append(contacts, contact)
	}
	if rows.Err() != nil {
		return nil, errors.New("list contacts failed")
	}
	return contacts, nil
}
func readSummaries(rows *sql.Rows) ([]auth.UserSummary, error) {
	defer func() { _ = rows.Close() }()
	users := make([]auth.UserSummary, 0)
	for rows.Next() {
		var user auth.UserSummary
		if err := rows.Scan(&user.ID, &user.Username, &user.AvatarVersion); err != nil {
			return nil, errors.New("read public users failed")
		}
		users = append(users, user)
	}
	if err := rows.Err(); err != nil {
		return nil, errors.New("read public users failed")
	}
	return users, nil
}
func (r *Repository) AddContact(ctx context.Context, owner, contact string) error {
	return r.upsertContact(ctx, owner, contact, auth.ContactManual)
}

// upsertContact is storage only. The future automatic path must authorize
// and fence its write in the same transaction, not call this unguarded.
func (r *Repository) upsertContact(ctx context.Context, owner, contact string, origin auth.ContactOrigin) error {
	tx, active, err := r.beginContactWriter(ctx, owner)
	if err != nil {
		return contactWriteError(err)
	}
	defer func() { _ = tx.Rollback() }()
	result, err := tx.ExecContext(ctx, `INSERT INTO auth.contacts AS c (user_id,contact_id,origin) VALUES($1,$2,$3)
 ON CONFLICT(user_id,contact_id) DO UPDATE SET origin=EXCLUDED.origin
 WHERE c.origin='auto' AND EXCLUDED.origin='manual'`, owner, contact, origin)
	if err == nil {
		changed, err := result.RowsAffected()
		if err != nil {
			return errors.New("add contact failed")
		}
		if active && changed != 0 {
			if err := bumpContactRevision(ctx, tx, owner, contact); err != nil {
				return contactWriteError(err)
			}
		}
		if err := tx.Commit(); err != nil {
			return errors.New("add contact failed")
		}
		return nil
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23503" {
		switch pg.ConstraintName {
		case "contacts_contact_id_fkey":
			return auth.ErrUserNotFound
		case "contacts_user_id_fkey":
			return auth.ErrInvalidIdentity
		}
	}
	return errors.New("add contact failed")
}

// The legacy contacts endpoints retain internal_error on indeterminate
// writes. Their callers must refresh instead of replaying the old intent.
func contactWriteError(err error) error {
	if errors.Is(err, auth.ErrInvalidIdentity) {
		return err
	}
	return errors.New("contact write failed")
}

func (r *Repository) RemoveContact(ctx context.Context, owner, contact string) error {
	tx, active, err := r.beginContactWriter(ctx, owner)
	if err != nil {
		return contactWriteError(err)
	}
	defer func() { _ = tx.Rollback() }()
	_, err = tx.ExecContext(ctx, `DELETE FROM auth.contacts WHERE user_id=$1 AND contact_id=$2`, owner, contact)
	if err != nil {
		return errors.New("remove contact failed")
	}
	if active {
		if err := bumpContactRevision(ctx, tx, owner, contact); err != nil {
			return contactWriteError(err)
		}
	}
	if err := tx.Commit(); err != nil {
		return errors.New("remove contact failed")
	}
	return nil
}
