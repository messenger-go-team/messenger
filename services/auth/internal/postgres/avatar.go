package postgres

import (
	"context"
	"database/sql"
	"errors"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/messenger-go-team/messenger/services/auth/internal/auth"
)

func (r *Repository) ReplaceAvatar(ctx context.Context, owner string, avatar auth.Avatar) (string, error) {
	var version string
	// One statement serializes replacements for this owner. Retrying the
	// same canonical image keeps its version stable.
	err := r.db.QueryRowContext(ctx, `INSERT INTO auth.user_avatars AS current_avatar (user_id, content_type, content)
 VALUES ($1, $2, $3)
 ON CONFLICT (user_id) DO UPDATE SET
    version = CASE WHEN current_avatar.content_type = EXCLUDED.content_type AND current_avatar.content = EXCLUDED.content
                   THEN current_avatar.version ELSE EXCLUDED.version END,
    content_type = EXCLUDED.content_type,
    content = EXCLUDED.content
 RETURNING version`, owner, avatar.ContentType, avatar.Content).Scan(&version)
	if err == nil {
		return version, nil
	}
	var pg *pgconn.PgError
	if errors.As(err, &pg) && pg.Code == "23503" && pg.ConstraintName == "user_avatars_user_id_fkey" {
		return "", auth.ErrInvalidIdentity
	}
	return "", errors.New("replace user avatar failed")
}

func (r *Repository) DeleteAvatar(ctx context.Context, owner string) error {
	result, err := r.db.ExecContext(ctx, `DELETE FROM auth.user_avatars WHERE user_id = $1`, owner)
	if err != nil {
		return errors.New("delete user avatar failed")
	}
	n, err := result.RowsAffected()
	if err != nil {
		return errors.New("delete user avatar failed")
	}
	if n == 0 {
		return auth.ErrAvatarNotFound
	}
	return nil
}

func (r *Repository) ReadAvatar(ctx context.Context, viewer, owner string) (auth.Avatar, string, error) {
	var avatar auth.Avatar
	var version, contentType sql.NullString
	// A missing viewer yields no row. A missing owner or avatar yields
	// NULL columns for an existing viewer. Both checks use one snapshot.
	err := r.db.QueryRowContext(ctx, `SELECT avatar.version, avatar.content_type, avatar.content
 FROM auth.users AS viewer
 LEFT JOIN auth.user_avatars AS avatar ON avatar.user_id = $2
 WHERE viewer.id = $1`, viewer, owner).Scan(&version, &contentType, &avatar.Content)
	if errors.Is(err, sql.ErrNoRows) {
		return auth.Avatar{}, "", auth.ErrInvalidIdentity
	}
	if err != nil {
		return auth.Avatar{}, "", errors.New("read user avatar failed")
	}
	if !version.Valid {
		return auth.Avatar{}, "", auth.ErrAvatarNotFound
	}
	avatar.ContentType = contentType.String
	return avatar, version.String, nil
}
