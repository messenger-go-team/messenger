package attachments

import "golang.org/x/sys/unix"

func attachmentMountWritable(fd int) error {
	var status unix.Statfs_t
	if err := unix.Fstatfs(fd, &status); err != nil {
		return err
	}
	if status.Flags&unix.ST_RDONLY != 0 {
		return unix.EROFS
	}
	return nil
}
