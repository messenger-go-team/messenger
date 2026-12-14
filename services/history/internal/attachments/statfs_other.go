//go:build !linux

package attachments

import "syscall"

func allocationBlockSize(fs syscall.Statfs_t) int64 { return int64(fs.Bsize) }
