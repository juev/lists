//go:build !unix

package main

import (
	"os"
)

// openPinnedRegular opens name inside the pinned blobs directory for reading,
// refusing links and special files from the checked directory entry. Platforms
// in this build do not expose the non-blocking open flags; the Lstat before the
// open rejects every non-regular entry, and the visible entry is checked again
// after the open, because a root handle resolves in-root links: the descriptor
// alone does not establish what the name is now. A regular entry that changed
// identity between the two calls is errPinnedReplaced, as on the non-blocking
// platforms, so the caller re-verifies the name instead of failing the upload;
// a link or a special file stays fs.ErrInvalid.
func openPinnedRegular(blobs *os.Root, name string) (*os.File, error) {
	return openPinnedRegularMode(blobs, name, os.O_RDONLY)
}

func openPinnedRegularMode(root *os.Root, name string, mode int) (*os.File, error) {
	return openPinnedRegularWith(root, name, func(name string) (*os.File, error) {
		return root.OpenFile(name, mode, 0)
	})
}
