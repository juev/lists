//go:build unix

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	sqlite3 "github.com/ncruces/go-sqlite3"
)

// swapBlobsHook, when set, runs inside the lists_swap_blobs SQL function. It
// lets a test move the visible blobs directory during an upload's field writes.
var swapBlobsHook atomic.Pointer[func()]

// stagedBlobFixture builds a vetted blobs root and stages body into it. It
// returns the pinned directory, the digest and size of the staged bytes, and
// the staged name, with both roots closed by the test cleanup.
func stagedBlobFixture(t *testing.T, body []byte) (root, blobs *os.Root, digest string, size int64, staged string) {
	t.Helper()
	dataDir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dataDir, attachmentBlobDir), 0o700); err != nil {
		t.Fatal(err)
	}
	var err error
	root, err = os.OpenRoot(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	blobs, err = attachmentBlobs(root)
	if err != nil {
		t.Fatalf("vet the plain blobs directory: %v", err)
	}
	t.Cleanup(func() { blobs.Close() })
	source := filepath.Join(t.TempDir(), "source")
	if err := os.WriteFile(source, body, 0o600); err != nil {
		t.Fatal(err)
	}
	digest, size, staged, _, err = stageAttachmentBlob(blobs, source, 0)
	if err != nil {
		t.Fatal(err)
	}
	return root, blobs, digest, size, staged
}

// TestFreshPublishIsWithdrawnOnCancellationBeforeCommit pins the fresh-digest
// cancellation boundary: the digest is linked after the rows were written, the
// request is then cancelled, and COMMIT is skipped. The transaction is still
// open, so the upload still owns the writer lock and the commit is definitely
// not attempted; the fresh, unreferenced name must be withdrawn instead of
// left behind.
func TestFreshPublishIsWithdrawnOnCancellationBeforeCommit(t *testing.T) {
	body := []byte(uploadPDF + "fresh cancellation boundary probe")
	root, blobs, digest, size, staged := stagedBlobFixture(t, body)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := &commitRecorder{}
	var created bool
	var linked os.FileInfo
	last := func() error {
		var err error
		created, linked, err = publishAttachmentBlob(ctx, root, blobs, digest, staged, size)
		if err == nil {
			// The link is done; cancel before COMMIT can run.
			cancel()
		}
		return err
	}
	withdraw := func() { withdrawFreshBlob(blobs, digest, created, linked) }

	if err := finishAttachmentCommit(ctx, rec, last, nil, withdraw); !errors.Is(err, context.Canceled) {
		t.Fatalf("finishAttachmentCommit = %v, want context.Canceled", err)
	}
	if rec.commits != 0 {
		t.Fatalf("finishAttachmentCommit committed %d times after cancellation", rec.commits)
	}
	if _, err := blobs.Lstat(digest); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("fresh digest survived a cancellation before COMMIT: %v", err)
	}
}

// TestReplacedFreshPublishIsNotWithdrawnOnCancellation keeps the withdrawal
// from removing a name that no longer holds the inode this upload linked. A
// digest replaced between the link and the cancellation is left untouched.
func TestReplacedFreshPublishIsNotWithdrawnOnCancellation(t *testing.T) {
	body := []byte(uploadPDF + "replaced cancellation boundary probe")
	root, blobs, digest, size, staged := stagedBlobFixture(t, body)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := &commitRecorder{}
	var created bool
	var linked os.FileInfo
	replacement := []byte("a replacement this upload does not own")
	last := func() error {
		var err error
		created, linked, err = publishAttachmentBlob(ctx, root, blobs, digest, staged, size)
		if err != nil {
			return err
		}
		if err := blobs.Remove(digest); err != nil {
			return err
		}
		if err := blobs.WriteFile(digest, replacement, 0o600); err != nil {
			return err
		}
		cancel()
		return nil
	}
	withdraw := func() { withdrawFreshBlob(blobs, digest, created, linked) }

	if err := finishAttachmentCommit(ctx, rec, last, nil, withdraw); !errors.Is(err, context.Canceled) {
		t.Fatalf("finishAttachmentCommit = %v, want context.Canceled", err)
	}
	if rec.commits != 0 {
		t.Fatalf("finishAttachmentCommit committed %d times after cancellation", rec.commits)
	}
	got, err := blobs.ReadFile(digest)
	if err != nil || !bytes.Equal(got, replacement) {
		t.Fatalf("withdrawal removed a replaced digest: %q %v", got, err)
	}
}

// TestReferencedUploadChecksBindingAfterWrites proves the already-referenced
// path checks the visible blobs binding after the attachment rows are written.
// A SQL trigger moves the blobs directory aside while the second upload is
// writing its fields; the early restore has already run against the good
// binding, so only the final check can refuse the commit. The upload must fail
// without a new row, leaving the referenced blob in the vetted directory.
func TestReferencedUploadChecksBindingAfterWrites(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir := t.TempDir()
	task := seedUploadTask(t, cli, dir, "referenced binding after writes")

	db, _ := openRecordingStore(t, dir, func(c *sqlite3.Conn) error {
		return c.CreateFunction("lists_swap_blobs", 0, sqlite3.INNOCUOUS, func(_ sqlite3.Context, _ ...sqlite3.Value) {
			if f := swapBlobsHook.Load(); f != nil {
				(*f)()
			}
		})
	})

	body := []byte(uploadPDF + "referenced binding probe")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	blobsDir := filepath.Join(dir, attachmentBlobDir)
	renamed := filepath.Join(dir, "vetted-before-replacement")
	disposable := filepath.Join(dir, "disposable")

	// The first upload publishes the digest and its row, so the second upload
	// sees the digest as already referenced.
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	first := goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if first.Code != http.StatusOK {
		t.Fatalf("first upload: HTTP %d %s", first.Code, first.Body.String())
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 1 {
		t.Fatalf("first upload left %d attachment rows, want 1", n)
	}

	// Swap the visible blobs directory from inside the second upload's field
	// writes, after the referenced digest was already restored/verified.
	var swapErr error
	var swapped atomic.Bool
	swap := func() {
		if !swapped.CompareAndSwap(false, true) {
			return
		}
		if err := os.Rename(blobsDir, renamed); err != nil {
			swapErr = err
			return
		}
		if err := os.Mkdir(disposable, 0o700); err != nil {
			swapErr = err
			return
		}
		if err := os.Symlink("disposable", blobsDir); err != nil {
			swapErr = err
		}
	}
	swapBlobsHook.Store(&swap)
	t.Cleanup(func() { swapBlobsHook.Store(nil) })
	trigger := `CREATE TRIGGER swap_blobs_before_task BEFORE INSERT ON fields
		WHEN NEW.kind='attachment' AND NEW.field='task'
		BEGIN SELECT lists_swap_blobs(); END`
	if _, err := db.ExecContext(t.Context(), trigger); err != nil {
		t.Fatal(err)
	}

	second := goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if swapErr != nil {
		t.Fatalf("swap the blobs binding: %v", swapErr)
	}
	if !swapped.Load() {
		t.Fatal("the swap never ran")
	}
	if second.Code != http.StatusInternalServerError {
		t.Fatalf("upload whose binding changed after writes: HTTP %d %s", second.Code, second.Body.String())
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 1 {
		t.Fatalf("binding-changed upload left %d attachment rows, want the first only", n)
	}
	if entries := readDirNames(t, renamed); !equalNames(entries, []string{digest}) {
		t.Fatalf("vetted blobs directory holds %v, want only %s", entries, digest)
	}
	if entries := readDirNames(t, disposable); len(entries) != 0 {
		t.Fatalf("binding check wrote through the replacement: %v", entries)
	}
}
