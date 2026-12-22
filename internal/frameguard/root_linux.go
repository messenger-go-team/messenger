//go:build linux

package frameguard

import (
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

type stamp struct{ dev, ino int64 }

type Root struct {
	path   string
	file   *os.File
	id     Identity
	anchor stamp
}

type Owner struct {
	file          *os.File
	Device, Inode int64
}

func Open(path, installation string) (*Root, error) {
	if !filepath.IsAbs(path) || !CanonicalUUID(installation) {
		return nil, ErrIdentity
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, ErrIdentity
	}
	dir := os.NewFile(uintptr(fd), "frame-guard-root")
	root := &Root{path: path, file: dir}
	ok := false
	defer func() {
		if !ok {
			_ = dir.Close()
		}
	}()
	var fs unix.Statfs_t
	if err := unix.Fstatfs(fd, &fs); err != nil || (fs.Type != unix.EXT4_SUPER_MAGIC && fs.Type != unix.XFS_SUPER_MAGIC) {
		return nil, ErrUnsupported
	}
	st, err := identity(dir, unix.S_IFDIR)
	if err != nil {
		return nil, err
	}
	anchor, err := checkAnchor(dir, installation, st.dev)
	if err != nil {
		return nil, err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil || !CanonicalUUID(strings.TrimSpace(string(boot))) {
		return nil, ErrIdentity
	}
	root.id = Identity{installation, strings.TrimSpace(string(boot)), st.dev, st.ino}
	root.anchor = anchor
	ok = true
	return root, nil
}

func (r *Root) Identity() Identity { return r.id }
func (r *Root) Close() error       { return r.file.Close() }

func (r *Root) Check() error {
	// Re-open the configured path; using only the pinned directory fd would
	// silently accept an unmount/replacement while these processes stay alive.
	candidate, err := Open(r.path, r.id.Installation)
	if err != nil {
		return err
	}
	defer func() { _ = candidate.Close() }()
	if candidate.id != r.id || candidate.anchor != r.anchor {
		return ErrIdentity
	}
	return nil
}

func identity(file *os.File, kind uint32) (stamp, error) {
	var st unix.Stat_t
	if err := unix.Fstat(int(file.Fd()), &st); err != nil ||
		st.Mode&unix.S_IFMT != kind || st.Ino == 0 || st.Dev > math.MaxInt64 || st.Ino > math.MaxInt64 {
		return stamp{}, ErrIdentity
	}
	if kind == unix.S_IFREG && st.Nlink != 1 {
		return stamp{}, ErrIdentity
	}
	return stamp{int64(st.Dev), int64(st.Ino)}, nil
}

func checkAnchor(dir *os.File, installation string, device int64) (stamp, error) {
	fd, err := unix.Openat(int(dir.Fd()), AnchorName, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		return stamp{}, ErrIdentity
	}
	file := os.NewFile(uintptr(fd), "frame-guard-anchor")
	defer func() { _ = file.Close() }()
	st, err := identity(file, unix.S_IFREG)
	if err != nil || st.dev != device {
		return stamp{}, ErrIdentity
	}
	body, err := io.ReadAll(io.LimitReader(file, 38))
	if err != nil || string(body) != installation+"\n" {
		return stamp{}, ErrIdentity
	}
	return st, nil
}

func (r *Root) openOwner(id string, extra int) (*Owner, error) {
	if !CanonicalUUID(id) || r.Check() != nil {
		return nil, ErrIdentity
	}
	fd, err := unix.Openat(int(r.file.Fd()), id, unix.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK|extra, 0600)
	if err != nil {
		return nil, ErrIdentity
	}
	file := os.NewFile(uintptr(fd), "frame-guard-owner")
	st, err := identity(file, unix.S_IFREG)
	if err != nil || st.dev != r.id.Device {
		_ = file.Close()
		return nil, ErrIdentity
	}
	return &Owner{file: file, Device: st.dev, Inode: st.ino}, nil
}

// Create never reuses or unlinks an owner file. Keep the returned descriptor
// until every final writer is canceled, joined and physically unable to send.
func (r *Root) Create(id string) (*Owner, error) {
	owner, err := r.openOwner(id, unix.O_CREAT|unix.O_EXCL)
	if err != nil {
		return nil, err
	}
	ok, err := owner.tryLock()
	if err != nil || !ok {
		_ = owner.Close()
		return nil, ErrIdentity
	}
	return owner, nil
}

func (o *Owner) Close() error { return o.file.Close() }

func (o *Owner) tryLock() (bool, error) {
	lock := unix.Flock_t{Type: unix.F_WRLCK, Whence: unix.SEEK_SET}
	err := unix.FcntlFlock(o.file.Fd(), unix.F_OFD_SETLK, &lock)
	if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EACCES) {
		return false, nil
	}
	return err == nil, err
}

// Probe opens an independent file description, then tries the whole-file
// lock on the exact inode. Nil,nil means a living owner or another reaper
// still holds the lock. A returned proof must remain held through retirement.
// Missing paths and different epochs are never evidence of process death.
func (r *Root) Probe(id string, root Identity, device, inode int64) (*Owner, error) {
	if root != r.id {
		return nil, ErrIdentity
	}
	owner, err := r.openOwner(id, 0)
	if err != nil {
		return nil, err
	}
	if owner.Device != device || owner.Inode != inode {
		_ = owner.Close()
		return nil, ErrIdentity
	}
	held, err := owner.tryLock()
	if err != nil || !held {
		_ = owner.Close()
		return nil, err
	}
	return owner, nil
}
