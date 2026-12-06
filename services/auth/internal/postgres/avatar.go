package postgres

import (
	"context"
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
