// Package attachments implements durable, quota-limited attachment storage.
package attachments

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

var ErrQuota = errors.New("attachment storage quota exceeded")
var ErrTooLarge = errors.New("attachment exceeds reservation")

type Store struct {
	DB           *sql.DB // Short metadata and cleanup operations.
	UploadDB     *sql.DB // Dedicated to connections pinned by active streams; nil uses DB.
	Dir          string
	Quota        int64
	MinFree      int64
	statfs       func(string, *syscall.Statfs_t) error // nil uses syscall.Statfs
	orphanMu     sync.Mutex
	orphanDir    *os.File
	cleanupMu    sync.Mutex
	cleanupAfter time.Time
	cleanupID    string
}

type Metadata struct {
	ID, ObjectKey, ChatID, UploaderID, Filename, ContentType string
	Size                                                     int64
	ExpiresAt                                                time.Time
	HasThumbnail                                             bool
}

// Upload reserves the maximum number of bytes before consuming the stream.
// This low-level entry point is for trusted callers; HTTP uses AcquireUploadWriter
// and its authorized Upload method. The source must unblock Read when Close is
// called; Upload owns and closes it.
func (s *Store) Upload(ctx context.Context, chat, user, filename, contentType string, reserve int64, src io.ReadCloser) (Metadata, error) {
	return s.upload(ctx, nil, chat, user, filename, contentType, reserve, src)
}

// A session advisory lock distinguishes a live upload from a crashed process.
func (s *Store) upload(ctx context.Context, admitted *sql.Conn, chat, user, filename, contentType string, reserve int64, src io.ReadCloser) (Metadata, error) {
	closeSource := sync.OnceFunc(func() { _ = src.Close() })
	defer closeSource()
	stopClose := context.AfterFunc(ctx, closeSource)
	defer stopClose()
	if reserve <= 0 || reserve == math.MaxInt64 || s.Quota <= 0 || s.MinFree < 0 || !utf8.ValidString(filename) || len(filename) == 0 || len(filename) > 255 {
		return Metadata{}, errors.New("invalid storage limits")
	}
	if err := os.MkdirAll(s.Dir, 0700); err != nil {
		return Metadata{}, err
	}
	conn := admitted
	if conn == nil {
		var err error
		conn, err = s.writerDB().Conn(ctx)
		if err != nil {
			return Metadata{}, err
		}
		defer func() { _ = conn.Close() }()
	}
	reservationCtx := ctx
	cancelReservation := func() {}
	if admitted != nil {
		reservationCtx, cancelReservation = context.WithTimeout(ctx, reservationTimeout)
		defer cancelReservation()
	}
	tx, err := conn.BeginTx(reservationCtx, nil)
	if err != nil {
		return Metadata{}, err
	}
	defer func() { _ = tx.Rollback() }()
	// All upload writers share this admission lock, including pre-v8
	// History. The transaction-local marker tells the v8 database guard
	// that this writer includes any stored derivatives in its budget.
	if _, err = tx.ExecContext(reservationCtx, `SELECT pg_advisory_xact_lock(248,1),
		set_config('messenger.attachment_quota_version','8',true)`); err != nil {
		return Metadata{}, err
	}
	var fs syscall.Statfs_t
	statfs := s.statfs
	if statfs == nil {
		statfs = syscall.Statfs
	}
	if err = statfs(s.Dir, &fs); err != nil {
		return Metadata{}, err
	}
	block := allocationBlockSize(fs)
	if block <= 0 {
		return Metadata{}, errors.New("invalid attachment filesystem block size")
	}
	used, reserved, reservedBlocks, err := storageUsage(reservationCtx, tx, block)
	if err != nil {
		return Metadata{}, err
	}
	// Read available blocks after the reservation snapshot: if an upload
	// finalized before that snapshot, its fsync must already affect this stat.
	if err = statfs(s.Dir, &fs); err != nil {
		return Metadata{}, err
	}
	if allocationBlockSize(fs) != block {
		return Metadata{}, errors.New("attachment filesystem block size changed")
	}
	if admitted != nil {
		if err = checkUploadReservation(reservationCtx, tx, chat, user); err != nil {
			return Metadata{}, err
		}
	}
	if used > s.Quota || reserved > s.Quota-used || reserve > s.Quota-used-reserved ||
		!fitsFreeBlocks(fs.Bavail, uint64(block), uint64(s.MinFree), uint64(reservedBlocks), uint64(reserve)) {
		return Metadata{}, ErrQuota
	}
	var m Metadata
	m.ChatID, m.UploaderID, m.Filename, m.ContentType = chat, user, filename, contentType
	err = tx.QueryRowContext(reservationCtx, "INSERT INTO history.attachments(chat_id,uploader_id,filename,content_type,size_bytes,reserved_bytes,state) VALUES($1,$2,$3,$4,0,$5,'uploading') RETURNING id,object_key", chat, user, filename, contentType, reserve).Scan(&m.ID, &m.ObjectKey)
	if err != nil {
		return Metadata{}, err
	}
	if _, err = tx.ExecContext(reservationCtx, "SELECT pg_advisory_lock(hashtextextended($1, 248))", m.ID); err != nil {
		_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		return Metadata{}, err
	}
	defer func() {
		unlockCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		var unlocked bool
		if e := conn.QueryRowContext(unlockCtx, "SELECT pg_advisory_unlock(hashtextextended($1, 248))", m.ID).Scan(&unlocked); e != nil || !unlocked {
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
		}
	}()
	path := filepath.Join(s.Dir, m.ObjectKey)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return Metadata{}, err
	}
	defer func() { _ = f.Close() }()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = os.Remove(path)
		return Metadata{}, err
	}
	complete, finalizeStarted, committed := false, false, false
	defer func() {
		if !complete && !finalizeStarted {
			removeErr := os.Remove(path)
			if removeErr == nil {
				if dir, e := os.Open(s.Dir); e == nil {
					removeErr = dir.Sync()
					_ = dir.Close()
				} else {
					removeErr = e
				}
			}
			if committed && (removeErr == nil || errors.Is(removeErr, os.ErrNotExist)) {
				cleanupCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_, _ = conn.ExecContext(cleanupCtx, "DELETE FROM history.attachments WHERE id=$1 AND state='uploading'", m.ID)
			}
		}
	}()
	// The exclusive file lock exists before the reservation becomes visible,
	// and stays held until the writer has stopped, even if PostgreSQL disconnects.
	if err = tx.Commit(); err != nil {
		return Metadata{}, err
	}
	cancelReservation()
	committed = true
	size, copyErr := io.Copy(f, io.LimitReader(src, reserve))
	if copyErr == nil && size == reserve {
		var probe [1]byte
		n, probeErr := io.ReadFull(src, probe[:])
		if n != 0 {
			copyErr = ErrTooLarge
		} else if probeErr != nil && !errors.Is(probeErr, io.EOF) {
			copyErr = probeErr
		}
	}
	if ctx.Err() != nil {
		copyErr = ctx.Err()
	}
	if copyErr == nil {
		copyErr = f.Sync()
	}
	if copyErr != nil {
		return Metadata{}, copyErr
	}
	dir, err := os.Open(s.Dir)
	if err != nil {
		return Metadata{}, err
	}
	err = dir.Sync()
	_ = dir.Close()
	if err != nil {
		return Metadata{}, err
	}
	finalizeStarted = true
	err = conn.QueryRowContext(ctx, "UPDATE history.attachments SET state='ready', size_bytes=$2, reserved_bytes=0, expires_at=clock_timestamp()+interval '24 hours' WHERE id=$1 AND state='uploading' RETURNING expires_at", m.ID, size).Scan(&m.ExpiresAt)
	if err != nil {
		return Metadata{}, fmt.Errorf("finish attachment: %w", err)
	}
	complete = true
	m.Size = size
	return m, nil
}

// Sum per-file ceilings, not the ceiling of the aggregate. Division and
// remainder avoid overflow near the maximum logical file size. Thumbnails
// live in PostgreSQL, so their logical bytes count but not file reservations.
func storageUsage(ctx context.Context, tx *sql.Tx, block int64) (used, reserved, reservedBlocks int64, err error) {
	err = tx.QueryRowContext(ctx, `SELECT
		coalesce(sum(size_bytes + coalesce(octet_length(thumbnail_data), 0)), 0),
		coalesce(sum(reserved_bytes), 0),
		coalesce(sum(reserved_bytes / $1 + CASE WHEN reserved_bytes % $1 = 0 THEN 0 ELSE 1 END),0)
		FROM history.attachments`, block).Scan(&used, &reserved, &reservedBlocks)
	return
}

// Work in allocation blocks throughout to avoid overflowing byte counts.
func fitsFreeBlocks(free, block, minFree, reserved, candidate uint64) bool {
	ceilBlocks := func(bytes uint64) uint64 {
		n := bytes / block
		if bytes%block != 0 {
			n++
		}
		return n
	}
	keep := ceilBlocks(minFree)
	return keep <= free && reserved <= free-keep && ceilBlocks(candidate) <= free-keep-reserved
}

// Cleanup performs one bounded database page and, at the end of a pass,
// advances the separate orphan scan.
func (s *Store) Cleanup(ctx context.Context) (bool, error) {
	removed, more, err := s.CleanupBatch(ctx)
	if err != nil || removed || more {
		return removed, err
	}
	return s.cleanupOrphan(ctx)
}

// CleanupBatch advances a keyset cursor by at most 128 eligible rows. A failed
// object is retried on the next full pass without starving later objects.
func (s *Store) CleanupBatch(ctx context.Context) (bool, bool, error) {
	s.cleanupMu.Lock()
	defer s.cleanupMu.Unlock()
	if s.cleanupID == "" {
		s.cleanupID = "00000000-0000-0000-0000-000000000000"
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT id,CASE WHEN state='ready' THEN expires_at ELSE created_at END AS eligible_at
  FROM history.attachments
  WHERE message_id IS NULL
   AND (CASE WHEN state='ready' THEN expires_at ELSE created_at END) <= statement_timestamp()
   AND ((CASE WHEN state='ready' THEN expires_at ELSE created_at END),id)>($1,$2::uuid)
  ORDER BY (CASE WHEN state='ready' THEN expires_at ELSE created_at END),id LIMIT 128`, s.cleanupAfter, s.cleanupID)
	if err != nil {
		return false, true, err
	}
	type candidate struct {
		id       string
		eligible time.Time
	}
	batch := make([]candidate, 0, 128)
	for rows.Next() {
		var c candidate
		if err = rows.Scan(&c.id, &c.eligible); err != nil {
			break
		}
		batch = append(batch, c)
	}
	if err == nil {
		err = rows.Err()
	}
	_ = rows.Close()
	if err != nil {
		return false, true, err
	}
	var firstErr error
	for _, c := range batch {
		s.cleanupAfter, s.cleanupID = c.eligible, c.id
		removed, e := s.cleanupOne(ctx, c.id)
		if e != nil && firstErr == nil {
			firstErr = e
		}
		if removed {
			return true, true, nil
		}
		if ctx.Err() != nil {
			return false, true, ctx.Err()
		}
	}
	if len(batch) == 128 {
		return false, true, firstErr
	}
	s.cleanupAfter = time.Time{}
	s.cleanupID = ""
	return false, false, firstErr
}

// cleanupOne locks the database row and file before claiming a deletion.
// Upload keeps the file lock through its entire writing phase, independently
// of PostgreSQL session lifetime. Attach locks the same row transactionally.
func (s *Store) cleanupOne(ctx context.Context, id string) (bool, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	var key, state string
	err = tx.QueryRowContext(ctx, `SELECT object_key,state FROM history.attachments
  WHERE id=$1 AND message_id IS NULL AND (state IN ('uploading','deleting') OR (state='ready' AND expires_at <= clock_timestamp()))
  AND pg_try_advisory_xact_lock(hashtextextended(id::text,248)) FOR UPDATE SKIP LOCKED`, id).Scan(&key, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err = os.Stat(s.Dir); err != nil {
		return false, err
	}
	path := filepath.Join(s.Dir, key)
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) || state == "ready" {
			return false, err
		}
	} else {
		defer func() { _ = f.Close() }()
		if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
				return false, nil
			}
			return false, err
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE history.attachments SET state='deleting' WHERE id=$1`, id); err != nil {
		return false, err
	}
	if err = tx.Commit(); err != nil {
		return false, err
	}
	if err = os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	dir, err := os.Open(s.Dir)
	if err != nil {
		return false, err
	}
	err = dir.Sync()
	_ = dir.Close()
	if err != nil {
		return false, err
	}
	if _, err = s.DB.ExecContext(ctx, `DELETE FROM history.attachments WHERE id=$1 AND state='deleting'`, id); err != nil {
		return false, err
	}
	return true, nil
}

// Close releases the directory cursor retained between bounded scans.
func (s *Store) Close() error {
	s.orphanMu.Lock()
	defer s.orphanMu.Unlock()
	if s.orphanDir == nil {
		return nil
	}
	err := s.orphanDir.Close()
	s.orphanDir = nil
	return err
}

func (s *Store) cleanupOrphan(ctx context.Context) (bool, error) {
	removed, _, err := s.SweepOrphans(ctx)
	return removed, err
}

// SweepOrphans advances at most one directory page. Existing keys are checked
// in one database query; only untracked candidates need an exclusive lock.
func (s *Store) SweepOrphans(ctx context.Context) (bool, bool, error) {
	s.orphanMu.Lock()
	defer s.orphanMu.Unlock()
	if s.orphanDir == nil {
		var err error
		s.orphanDir, err = os.Open(s.Dir)
		if errors.Is(err, os.ErrNotExist) {
			return false, false, nil
		}
		if err != nil {
			return false, false, err
		}
	}
	entries, readErr := s.orphanDir.ReadDir(128)
	more := !errors.Is(readErr, io.EOF)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		_ = s.orphanDir.Close()
		s.orphanDir = nil
		return false, false, readErr
	}
	cutoff := time.Now().Add(-24 * time.Hour)
	var keys []string
	for _, entry := range entries {
		if ctx.Err() != nil {
			return false, more, ctx.Err()
		}
		if !objectKey(entry.Name()) || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err == nil && info.Mode().IsRegular() && info.ModTime().Before(cutoff) {
			keys = append(keys, entry.Name())
		}
	}
	if !more {
		defer func() { _ = s.orphanDir.Close(); s.orphanDir = nil }()
	}
	if len(keys) == 0 {
		return false, more, nil
	}
	rows, err := s.DB.QueryContext(ctx, `SELECT object_key::text FROM history.attachments WHERE object_key=ANY($1::uuid[])`, keys)
	if err != nil {
		return false, more, err
	}
	known := make(map[string]bool, len(keys))
	for rows.Next() {
		var key string
		if err = rows.Scan(&key); err != nil {
			break
		}
		known[key] = true
	}
	if err == nil {
		err = rows.Err()
	}
	_ = rows.Close()
	if err != nil {
		return false, more, err
	}
	removed := false
	var firstErr error
	for _, key := range keys {
		if known[key] {
			continue
		}
		didRemove, e := s.removeOrphan(ctx, key, cutoff)
		if e != nil && firstErr == nil {
			firstErr = e
		}
		removed = removed || didRemove
		if ctx.Err() != nil {
			return removed, more, ctx.Err()
		}
	}
	if removed {
		return true, more, nil
	}
	return false, more, firstErr
}

// removeOrphan serializes the final check against reservation transactions.
func (s *Store) removeOrphan(ctx context.Context, key string, cutoff time.Time) (bool, error) {
	path := filepath.Join(s.Dir, key)
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer func() { _ = f.Close() }()
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		if errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN) {
			return false, nil
		}
		return false, err
	}
	info, err := f.Stat()
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || !info.ModTime().Before(cutoff) {
		return false, nil
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(248,1)"); err != nil {
		return false, err
	}
	var exists bool
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM history.attachments WHERE object_key=$1)", key).Scan(&exists); err != nil {
		return false, err
	}
	if exists {
		return false, nil
	}
	current, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !os.SameFile(info, current) {
		return false, nil
	}
	if err = os.Remove(path); err != nil {
		return false, err
	}
	if err = s.orphanDir.Sync(); err != nil {
		return false, err
	}
	if err = tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

func objectKey(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i, c := range []byte(s) {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if c != '-' {
				return false
			}
			continue
		}
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// Attach must run in the same transaction that inserts the message. An UPDATE
// row lock serializes attachment with Cleanup and reevaluates expired state.
func Attach(ctx context.Context, tx *sql.Tx, id, message, chat, user string, position int) (bool, error) {
	var lockedID string
	err := tx.QueryRowContext(ctx, `SELECT id FROM history.attachments
 WHERE id=$1 AND chat_id=$2 AND uploader_id=$3 AND state='ready' AND message_id IS NULL
 AND size_bytes > 0 AND expires_at > clock_timestamp()
 FOR UPDATE`, id, chat, user).Scan(&lockedID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// Check the expiry after obtaining the row lock, including any lock wait.
	result, err := tx.ExecContext(ctx, `UPDATE history.attachments SET message_id=$2,position=$3
 WHERE id=$1 AND expires_at > clock_timestamp()`, lockedID, message, position)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}
