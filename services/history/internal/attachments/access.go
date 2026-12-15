package attachments

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"os"
	"time"

	"github.com/messenger-go-team/messenger/services/history/internal/chats"
)

const metadataTimeout = 5 * time.Second

// CheckUpload distinguishes a missing chat from an existing chat that the
// caller cannot use. A group is unsupported even for its own members.
func (s *Store) CheckUpload(ctx context.Context, chat, user string) error {
	ctx, cancel := context.WithTimeout(ctx, metadataTimeout)
	defer cancel()
	var kind string
	var member bool
	err := s.DB.QueryRowContext(ctx, `
		SELECT c.type, EXISTS (
			SELECT 1 FROM history.chat_members m WHERE m.chat_id=c.id AND m.user_id=$2
		) FROM history.chats c WHERE c.id=$1`, chat, user).Scan(&kind, &member)
	if errors.Is(err, sql.ErrNoRows) {
		return chats.ErrNotFound
	}
	if err != nil {
		return err
	}
	if !member {
		return chats.ErrForbidden
	}
	if kind != "personal" {
		return chats.ErrInvalid
	}
	return nil
}

// checkUploadReservation locks the chat type and membership through reservation
// commit. A concurrent deletion or type change either wins before this check or
// waits until admission commits. The transaction ends before file streaming.
func checkUploadReservation(ctx context.Context, tx *sql.Tx, chat, user string) error {
	var kind string
	err := tx.QueryRowContext(ctx, `SELECT type FROM history.chats WHERE id=$1 FOR SHARE`, chat).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return chats.ErrNotFound
	}
	if err != nil {
		return err
	}
	var member int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM history.chat_members WHERE chat_id=$1 AND user_id=$2 FOR KEY SHARE`, chat, user).Scan(&member)
	if errors.Is(err, sql.ErrNoRows) {
		return chats.ErrForbidden
	}
	if err != nil {
		return err
	}
	if kind != "personal" {
		return chats.ErrInvalid
	}
	return nil
}

const downloadAccessSQL = `
		FROM history.attachments a
		JOIN history.messages msg ON msg.id=a.message_id AND msg.chat_id=a.chat_id
		JOIN history.chats c ON c.id=a.chat_id AND c.type='personal'
		JOIN history.chat_members member ON member.chat_id=a.chat_id AND member.user_id=$2
		WHERE a.chat_id=$1 AND a.id=$3 AND a.state='ready'`

// OpenDownload authorizes and looks up the file in one statement. Neither
// an absent membership nor a mismatched/unattached ID discloses metadata.
func (s *Store) OpenDownload(ctx context.Context, chat, user, id string) (Metadata, io.ReadCloser, error) {
	ctx, cancel := context.WithTimeout(ctx, metadataTimeout)
	defer cancel()
	var m Metadata
	err := s.DB.QueryRowContext(ctx, `
		SELECT a.object_key, a.filename, a.size_bytes`+downloadAccessSQL, chat, user, id).Scan(&m.ObjectKey, &m.Filename, &m.Size)
	if errors.Is(err, sql.ErrNoRows) {
		return Metadata{}, nil, chats.ErrNotFound
	}
	if err != nil {
		return Metadata{}, nil, err
	}
	if !objectKey(m.ObjectKey) || m.Size < 1 {
		return Metadata{}, nil, errors.New("invalid stored attachment metadata")
	}
	root, err := os.OpenRoot(s.Dir)
	if err != nil {
		return Metadata{}, nil, err
	}
	defer func() { _ = root.Close() }()
	file, err := root.Open(m.ObjectKey)
	if errors.Is(err, os.ErrNotExist) {
		return Metadata{}, nil, chats.ErrNotFound
	}
	if err != nil {
		return Metadata{}, nil, err
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != m.Size {
		_ = file.Close()
		return Metadata{}, nil, errors.New("invalid stored attachment file")
	}
	return m, file, nil
}
