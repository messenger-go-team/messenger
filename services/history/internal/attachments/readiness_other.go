//go:build !linux

package attachments

// Non-Linux builds retain the effective access check in attachmentDirectoryReady.
func attachmentMountWritable(int) error { return nil }
