//go:build unix && !aix && !solaris && !illumos

package main

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// These are the FIFO fixtures of the last storage review. syscall.Mkfifo is
// missing on AIX, Solaris and illumos, so only this file carries that
// dependency; the rest of the publish guards run on every unix platform.

// TestPublishRefusesFIFODigestWithoutBlocking plants a FIFO under the digest
// name. Opening it for reading would block forever, so publish must refuse the
// special file from its metadata instead of opening it.
func TestPublishRefusesFIFODigestWithoutBlocking(t *testing.T) {
	dataDir := t.TempDir()
	blobsDir := filepath.Join(dataDir, attachmentBlobDir)
	if err := os.Mkdir(blobsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	blobs, err := attachmentBlobs(root)
	if err != nil {
		t.Fatalf("vet the plain blobs directory: %v", err)
	}
	defer blobs.Close()

	body := []byte(uploadPDF + "fifo digest probe")
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	digest, size, staged, _, err := stageAttachmentBlob(blobs, source, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(filepath.Join(blobsDir, digest), 0o600); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		_, _, err := publishAttachmentBlob(context.Background(), root, blobs, digest, staged, size)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatalf("publish accepted a FIFO digest; want a refusal")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("publish blocked opening the FIFO digest")
	}
	if info, err := os.Lstat(filepath.Join(blobsDir, digest)); err != nil || info.Mode()&fs.ModeNamedPipe == 0 {
		t.Fatalf("FIFO digest was changed: %v %v", info, err)
	}
}

// TestAttachmentBlobsRefusesFIFOSubrootWithoutBlocking is the static-FIFO
// control for the subroot: MkdirAll and the Lstat refuse a non-directory blobs
// entry before os.Root.OpenRoot (whose open has no non-blocking flag) is
// reached, so the upload fails instead of waiting on a FIFO.
func TestAttachmentBlobsRefusesFIFOSubrootWithoutBlocking(t *testing.T) {
	dataDir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dataDir, attachmentBlobDir), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	done := make(chan error, 1)
	go func() {
		_, err := attachmentBlobs(root)
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("attachmentBlobs accepted a FIFO subroot")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("attachmentBlobs blocked on a FIFO subroot")
	}
}
