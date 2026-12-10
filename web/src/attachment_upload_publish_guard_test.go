//go:build unix

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

// These are the defensive fixtures for the last storage review: a digest name
// that is a link, a digest name that is a FIFO, a blobs binding replaced after
// the digest was linked, and verification/commit boundaries that must honour
// request cancellation.

// TestAttachmentUploadRefusesInRootSymlinkDigest is the end-to-end fixture for
// a digest name that is a link inside the blobs directory to a regular file
// with the very bytes being uploaded. The store must not deduplicate onto the
// link: the read path refuses links, so a committed row would name an
// unreachable blob. The upload fails without a row and leaves the link alone.
func TestAttachmentUploadRefusesInRootSymlinkDigest(t *testing.T) {
	db, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	task := seedUploadTask(t, cli, dir, "in-root symlink digest target")
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	body := []byte(uploadPDF + "in-root symlink probe")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	blobs := filepath.Join(dir, "blobs")
	if err := os.MkdirAll(blobs, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(blobs, "target")
	if err := os.WriteFile(target, body, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target", filepath.Join(blobs, digest)); err != nil {
		t.Fatal(err)
	}

	got := goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if got.Code != 500 {
		t.Fatalf("upload over an in-root linked digest: HTTP %d %s", got.Code, got.Body.String())
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("linked-digest upload committed %d attachment rows", n)
	}
	if info, err := os.Lstat(filepath.Join(blobs, digest)); err != nil || info.Mode()&fs.ModeSymlink == 0 {
		t.Fatalf("digest link was changed: %v %v", info, err)
	}
	if data, err := os.ReadFile(target); err != nil || !bytes.Equal(data, body) {
		t.Fatalf("link target was changed: %v", err)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("linked-digest upload left temp dirs: %v", leftovers)
	}
}

// cancelAfterContext reports no cancellation for the first allowed Err calls
// and context.Canceled afterwards. It lets a test fire cancellation at a
// precise point inside a streaming operation without racing a timer.
type cancelAfterContext struct {
	context.Context
	allowed int
	calls   int
}

func (c *cancelAfterContext) Err() error {
	c.calls++
	if c.calls > c.allowed {
		return context.Canceled
	}
	return nil
}

// commitRecorder observes whether the commit boundary was reached.
type commitRecorder struct{ commits int }

func (c *commitRecorder) Commit() error {
	c.commits++
	return nil
}

// TestVerifyExistingBlobStopsOnCancellation proves dedup verification is
// bounded by the request context: a large existing blob is streamed in chunks
// and cancellation between chunks aborts the check instead of hashing the
// whole file and letting the upload commit.
func TestVerifyExistingBlobStopsOnCancellation(t *testing.T) {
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

	body := bytes.Repeat([]byte("0123456789abcdef"), 1<<14) // 256 KiB
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	if err := os.WriteFile(filepath.Join(blobsDir, digest), body, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := &cancelAfterContext{Context: context.Background(), allowed: 2}
	_, err = verifyExistingBlob(ctx, blobs, digest, int64(len(body)))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("verifyExistingBlob = %v, want context.Canceled", err)
	}
}

// TestFinishAttachmentCommitChecksAfterPublish pins the last boundary: the
// publication (whose dedup verification can be slow) runs first, the request
// context is checked after it, and COMMIT is reached only when that check
// passes. No SQL statement runs between the two.
func TestFinishAttachmentCommitChecksAfterPublish(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := &commitRecorder{}
	published := false
	err := finishAttachmentCommit(ctx, rec, func() error {
		published = true
		cancel()
		return nil
	}, nil, nil)
	if !published {
		t.Fatal("publish step did not run")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("finishAttachmentCommit = %v, want context.Canceled", err)
	}
	if rec.commits != 0 {
		t.Fatalf("finishAttachmentCommit committed %d times after cancellation", rec.commits)
	}

	rec = &commitRecorder{}
	if err := finishAttachmentCommit(context.Background(), rec, func() error { return fs.ErrInvalid }, nil, nil); !errors.Is(err, fs.ErrInvalid) {
		t.Fatalf("publish failure = %v, want fs.ErrInvalid", err)
	}
	if rec.commits != 0 {
		t.Fatalf("finishAttachmentCommit committed after a failed publish")
	}

	rec = &commitRecorder{}
	if err := finishAttachmentCommit(context.Background(), rec, nil, nil, nil); err != nil {
		t.Fatalf("finishAttachmentCommit without publish: %v", err)
	}
	if rec.commits != 1 {
		t.Fatalf("finishAttachmentCommit committed %d times, want 1", rec.commits)
	}
}

// TestPublishedBlobIsWithdrawnWhenBindingChanged is the fixture for the
// replaced-directory ordering: the digest was already linked into the pinned
// directory, then the visible blobs name stopped resolving to it. The boundary
// check after the link must withdraw the just-created digest and fail closed,
// leaving no committed row pointing at unreachable content.
func TestPublishedBlobIsWithdrawnWhenBindingChanged(t *testing.T) {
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

	body := []byte(uploadPDF + "binding boundary probe")
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	digest, _, staged, _, err := stageAttachmentBlob(blobs, source, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := blobs.Link(staged, digest); err != nil {
		t.Fatalf("link staged digest: %v", err)
	}

	renamed := filepath.Join(dataDir, "vetted-before-replacement")
	if err := os.Rename(blobsDir, renamed); err != nil {
		t.Fatal(err)
	}
	disposable := filepath.Join(dataDir, "disposable")
	if err := os.Mkdir(disposable, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("disposable", blobsDir); err != nil {
		t.Fatal(err)
	}

	if err := confirmBlobBinding(root, blobs, digest, true); err == nil {
		t.Fatal("boundary check accepted a replaced blobs binding")
	}
	if _, err := os.Lstat(filepath.Join(renamed, digest)); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("withdrawn digest is still linked in the vetted directory: %v", err)
	}
	if entries := readDirNames(t, disposable); len(entries) != 0 {
		t.Fatalf("boundary check wrote through the replacement: %v", entries)
	}
	if _, err := os.Lstat(filepath.Join(renamed, staged)); err != nil {
		t.Fatalf("staged file lost before the caller could remove it: %v", err)
	}
}
