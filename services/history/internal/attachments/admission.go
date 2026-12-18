package attachments

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"time"
)

const (
	uploadWriterWait   = time.Second
	reservationTimeout = 3 * time.Second
)

var ErrUploadBusy = errors.New("attachment upload writers busy")

// UploadWriter holds one slot in the streaming pool. Its caller must close it,
// including if request parsing fails before Upload.
type UploadWriter struct {
	store *Store
	conn  *sql.Conn
}

func (s *Store) writerDB() *sql.DB {
	if s.UploadDB != nil {
		return s.UploadDB
	}
	return s.DB
}

// AcquireUploadWriter bounds waiting for a streaming connection without
// imposing that deadline on any subsequent body read or database work.
func (s *Store) AcquireUploadWriter(ctx context.Context) (*UploadWriter, error) {
	wait, cancel := context.WithTimeout(ctx, uploadWriterWait)
	defer cancel()
	conn, err := s.writerDB().Conn(wait)
	if err != nil {
		if errors.Is(wait.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
			return nil, ErrUploadBusy
		}
		return nil, err
	}
	return &UploadWriter{store: s, conn: conn}, nil
}

// Upload rechecks chat membership before reserving bytes and owns the source.
func (w *UploadWriter) Upload(ctx context.Context, chat, user, filename, contentType string, reserve int64, src io.ReadCloser) (Metadata, error) {
	meta, err := w.store.upload(ctx, w.conn, chat, user, filename, contentType, reserve, src)
	if err == nil {
		meta.HasThumbnail = w.store.createThumbnail(ctx, w.conn, meta)
	}
	return meta, err
}

func (w *UploadWriter) Close() error { return w.conn.Close() }
