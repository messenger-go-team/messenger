package attachments

import (
	"context"
	"errors"
	"fmt"

	"golang.org/x/sys/unix"
)

// Ready checks the configured volume and the privileges of the same PostgreSQL
// role that serves attachment requests. It does not write to either dependency.
func (s *Store) Ready(ctx context.Context) error {
	if err := attachmentDirectoryReady(s.Dir); err != nil {
		return fmt.Errorf("attachment directory unavailable: %w", err)
	}

	rows, err := s.DB.QueryContext(ctx, `SELECT id, object_key, chat_id, uploader_id,
		filename, content_type, size_bytes, reserved_bytes, state, created_at,
		expires_at, message_id, thumbnail_type, thumbnail_data FROM history.attachments LIMIT 0`)
	if err != nil {
		return err
	}
	if err = rows.Close(); err != nil {
		return err
	}

	var allowed bool
	err = s.DB.QueryRowContext(ctx, `SELECT
		has_table_privilege('history.attachments', 'DELETE') AND
		(SELECT bool_and(has_column_privilege('history.attachments', c, 'INSERT'))
		 FROM unnest(ARRAY['chat_id','uploader_id','filename','content_type','size_bytes','reserved_bytes','state']) AS c) AND
		(SELECT bool_and(has_column_privilege('history.attachments', c, 'UPDATE'))
		 FROM unnest(ARRAY['state','size_bytes','reserved_bytes','expires_at']) AS c)`).Scan(&allowed)
	if err != nil {
		return err
	}
	if !allowed {
		return errors.New("attachment storage privileges unavailable")
	}
	return nil
}

func attachmentDirectoryReady(path string) error {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer func() { _ = unix.Close(fd) }()
	// Inspect the opened filesystem, since an emulated access check may
	// inspect permissions without noticing a read-only mount.
	if err := attachmentMountWritable(fd); err != nil {
		return err
	}
	// Check directory permissions with the effective service identity.
	return unix.Faccessat(fd, ".", unix.R_OK|unix.W_OK|unix.X_OK, unix.AT_EACCESS)
}
