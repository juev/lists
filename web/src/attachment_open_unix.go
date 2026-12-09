//go:build unix

package main

import (
	"io/fs"
	"os"
	"syscall"
)

// openPinnedRegular opens name inside the pinned blobs directory for reading,
// refusing links and special files instead of following them or blocking on
// them.
//
// The directory entry is checked first, without following it: a link,
// directory, FIFO or device is refused from its metadata, before any open that
// could wait (opening a FIFO for reading waits for a writer). The open is
// non-blocking as well, so a special file that replaces the entry after the
// check still cannot hang the upload; its fstat then fails the type check.
// os.Root adds O_NOFOLLOW to the openat call, but a Root resolves in-root links
// by design, so the effective no-follow guarantee is the Lstat plus comparison
// of the opened descriptor with the checked entry: a swap to another type or
// inode is refused, never adopted.
//
// Residual scope: a rename that replaces the entry with a link to the very same
// inode while the Lstat and the open are in flight is indistinguishable from
// the regular entry. Mutating the private blobs directory concurrently is
// administrative and outside the storage contract (see confirmBlobBinding).
func openPinnedRegular(blobs *os.Root, name string) (*os.File, error) {
	entry, err := blobs.Lstat(name)
	if err != nil {
		return nil, err
	}
	if entry.Mode()&fs.ModeSymlink != 0 || !entry.Mode().IsRegular() {
		return nil, fs.ErrInvalid
	}
	file, err := blobs.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	opened, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(entry, opened) {
		_ = file.Close()
		return nil, fs.ErrInvalid
	}
	return file, nil
}
