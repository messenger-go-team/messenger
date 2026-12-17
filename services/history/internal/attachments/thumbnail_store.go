package attachments

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"syscall"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
)

// A replica performs at most one optional decode at a time. Busy replicas
// don't queue uploads behind image work: the original remains usable.
var thumbnailWorker = make(chan struct{}, 1)

func (s *Store) createThumbnail(parent context.Context, conn *sql.Conn, m Metadata) bool {
	if thumbnailFormat(m.ContentType) == "" || !objectKey(m.ObjectKey) || m.Size < 1 || m.Size > maxThumbnailSourceBytes {
		return false
	}
	select {
	case thumbnailWorker <- struct{}{}:
		defer func() { <-thumbnailWorker }()
	default:
		return false
	}
	ctx, cancel := context.WithTimeout(parent, time.Second)
	defer cancel()
	root, err := os.OpenRoot(s.Dir)
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()
	file, err := root.Open(m.ObjectKey)
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	kind, data := encodeThumbnail(ctx, file, m.Size, m.ContentType)
	if len(data) == 0 {
		return false
	}

	// Serialize optional bytes with original upload reservations. The
	// original transaction is already committed and is never rolled back.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return false
	}
	defer func() { _ = tx.Rollback() }()
	var locked bool
	if err := tx.QueryRowContext(ctx, `SELECT pg_try_advisory_xact_lock(248,1)`).Scan(&locked); err != nil || !locked {
		return false
	}
	var fs syscall.Statfs_t
	statfs := s.statfs
	if statfs == nil {
		statfs = syscall.Statfs
	}
	if err := statfs(s.Dir, &fs); err != nil {
		return false
	}
	block := allocationBlockSize(fs)
	if block <= 0 {
		return false
	}
	used, reserved, blocks, err := storageUsage(ctx, tx, block)
	n := int64(len(data))
	if err != nil || used > s.Quota || reserved > s.Quota-used || n > s.Quota-used-reserved {
		return false
	}
	// Protect the upload volume's minimum margin if PostgreSQL shares its
	// filesystem. This is a conservative allowance for payload + WAL, not
	// a replacement for monitoring PostgreSQL's own filesystem.
	if err := statfs(s.Dir, &fs); err != nil || allocationBlockSize(fs) != block ||
		!fitsFreeBlocks(fs.Bavail, uint64(block), uint64(s.MinFree), uint64(blocks), uint64(2*n)) {
		return false
	}
	result, err := tx.ExecContext(ctx, `UPDATE history.attachments SET thumbnail_type=$2, thumbnail_data=$3
		WHERE id=$1 AND state='ready' AND message_id IS NULL AND thumbnail_data IS NULL`, m.ID, kind, data)
	if err != nil {
		return false
	}
	count, err := result.RowsAffected()
	return err == nil && count == 1 && tx.Commit() == nil
}

// GetThumbnail repeats the full original membership and linked-message check;
// an absent variant and an inaccessible attachment are indistinguishable.
func (s *Store) GetThumbnail(ctx context.Context, chat, user, id string) (string, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, metadataTimeout)
	defer cancel()
	var kind string
	var data []byte
	err := s.DB.QueryRowContext(ctx, `SELECT a.thumbnail_type, a.thumbnail_data`+downloadAccessSQL+
		` AND a.thumbnail_data IS NOT NULL`, chat, user, id).Scan(&kind, &data)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil, chats.ErrNotFound
	}
	if err != nil {
		return "", nil, err
	}
	if (kind != "image/jpeg" && kind != "image/png") || len(data) < 1 || len(data) > maxThumbnailBytes {
		return "", nil, errors.New("invalid stored attachment thumbnail")
	}
	return kind, data, nil
}
