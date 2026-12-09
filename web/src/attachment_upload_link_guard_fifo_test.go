//go:build unix && !aix && !solaris && !illumos

package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// syscall.Mkfifo is missing on AIX, Solaris and illumos, so only this file
// carries that dependency; the visible-entry link fixtures run on every unix
// platform.

// TestOpenPinnedRegularRefusesSpecialVisibleEntry is the visible-entry rule for
// a non-regular type: the descriptor is still the regular file that was opened,
// but a FIFO now sits at the name. The late look must refuse it without opening
// the FIFO, which is why the descriptor keeps its own type check as well.
func TestOpenPinnedRegularRefusesSpecialVisibleEntry(t *testing.T) {
	_, blobs, dir := verifyFixtureBlobs(t)
	body := []byte(uploadPDF + "fifo visible after the open")
	if err := os.WriteFile(fixtureBlobPath(dir, "digest"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	open := func(name string) (*os.File, error) {
		f, err := blobs.Open(name)
		if err != nil {
			return nil, err
		}
		if err := blobs.Remove(name); err != nil {
			_ = f.Close()
			t.Fatalf("withdraw %s before the fifo: %v", name, err)
		}
		if err := syscall.Mkfifo(filepath.Join(dir, attachmentBlobDir, name), 0o600); err != nil {
			_ = f.Close()
			t.Fatalf("make a fifo at %s: %v", name, err)
		}
		return f, nil
	}
	file, err := openPinnedRegularWith(blobs, "digest", open)
	if file != nil {
		_ = file.Close()
		t.Fatal("a descriptor whose name became a fifo was adopted")
	}
	if !errors.Is(err, fs.ErrInvalid) || errors.Is(err, errPinnedReplaced) {
		t.Fatalf("opening over a visible fifo = %v, want fs.ErrInvalid", err)
	}
}
