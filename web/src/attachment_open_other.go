//go:build !unix

package main

import (
	"io/fs"
	"os"
)

// openPinnedRegular opens name inside the pinned blobs directory for reading,
// refusing links and special files from the checked directory entry. Platforms
// in this build do not expose the non-blocking open flags; the Lstat before the
// open rejects every non-regular entry, and the opened descriptor is compared
// with the checked entry so a swap is refused rather than adopted.
func openPinnedRegular(blobs *os.Root, name string) (*os.File, error) {
	entry, err := blobs.Lstat(name)
	if err != nil {
		return nil, err
	}
	if entry.Mode()&fs.ModeSymlink != 0 || !entry.Mode().IsRegular() {
		return nil, fs.ErrInvalid
	}
	file, err := blobs.Open(name)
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
