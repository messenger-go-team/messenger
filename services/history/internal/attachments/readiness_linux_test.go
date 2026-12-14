package attachments

import (
	"errors"
	"os"
	"testing"

	"golang.org/x/sys/unix"
)

func TestAttachmentDirectoryReadOnlyMount(t *testing.T) {
	if err := attachmentDirectoryReady(t.TempDir()); err != nil {
		t.Fatalf("writable directory rejected: %v", err)
	}

	// CI containers normally expose a read-only /sys. A local Docker run
	// can provide a read-only bind mount of a writable directory instead.
	path := os.Getenv("HISTORY_TEST_READONLY_ATTACHMENTS_DIR")
	if path == "" {
		path = "/sys"
		var status unix.Statfs_t
		if err := unix.Statfs(path, &status); err != nil || status.Flags&unix.ST_RDONLY == 0 {
			t.Skip("set HISTORY_TEST_READONLY_ATTACHMENTS_DIR to exercise a read-only bind mount")
		}
	}
	if err := attachmentDirectoryReady(path); !errors.Is(err, unix.EROFS) {
		t.Fatalf("read-only mount: got %v, want EROFS", err)
	}
}
