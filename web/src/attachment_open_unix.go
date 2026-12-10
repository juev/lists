//go:build unix

package main

import (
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
// by design: a link placed at the name between the look and the open is
// followed to its target. The descriptor therefore proves what was opened, not
// what the name means now; openPinnedRegularWith checks the visible entry again
// after the open.
//
// A regular entry that another legitimate writer withdraws and republishes
// between the Lstat and the open is reported as errPinnedReplaced rather than
// as a refusal: the name is in motion, not hostile, and the caller re-runs the
// verification from the name instead of failing the upload (see
// openVerifiedBlob). A link or a special file on either side is fs.ErrInvalid,
// and a name that is gone is fs.ErrNotExist, as before.
//
// Residual scope: a rename that replaces the entry with a link to the very same
// inode after the late check and before the publish boundary is outside the
// storage contract; the private blobs directory is only written by trusted
// administration, and the publish re-checks the visible entry before adopting
// it (see confirmBlobBinding and acceptExistingBlob). No portable operation
// serializes arbitrary live namespace changes.
func openPinnedRegular(blobs *os.Root, name string) (*os.File, error) {
	return openPinnedRegularMode(blobs, name, os.O_RDONLY)
}

func openPinnedRegularMode(root *os.Root, name string, mode int) (*os.File, error) {
	return openPinnedRegularWith(root, name, func(name string) (*os.File, error) {
		return root.OpenFile(name, mode|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	})
}
