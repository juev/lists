package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	sqldriver "database/sql/driver"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// afterCommitHook lets a test run code between the upload transaction's COMMIT
// and the handler's reply. It is consulted by the recording driver's BeginTx
// wrapper in attachment_upload_cancel_test.go; production never sets it.
var afterCommitHook atomic.Pointer[func()]

// observedTx runs afterCommit once the driver's COMMIT returned success, so a
// test can move the store under the reply without racing.
type observedTx struct {
	sqldriver.Tx
	after *func()
}

func (t *observedTx) Commit() error {
	if err := t.Tx.Commit(); err != nil {
		return err
	}
	if t.after != nil {
		(*t.after)()
	}
	return nil
}

func recordingTaskStore(t *testing.T) (dir, task string) {
	t.Helper()
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir = t.TempDir()
	out, err := exec.CommandContext(t.Context(), cli, dir, "add", "Purge seam target").CombinedOutput()
	if err != nil {
		t.Fatalf("seed purge seam task: %v: %s", err, out)
	}
	return dir, strings.TrimSpace(string(out))
}

// TestAttachmentUploadRefusesLinkedBlobPaths is the harmless defensive fixture
// for path confinement: every linked component under the data directory is
// refused, and no byte lands outside it, even when the link target is a
// disposable directory of this test.
func TestAttachmentUploadRefusesLinkedBlobPaths(t *testing.T) {
	db, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	task := seedUploadTask(t, cli, dir, "linked blobs target")
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	body := []byte(uploadPDF)
	blobs := filepath.Join(dir, "blobs")
	outside := t.TempDir()
	keep := filepath.Join(outside, "keep.txt")
	if err := os.WriteFile(keep, []byte("fixture"), 0o600); err != nil {
		t.Fatal(err)
	}

	// A blobs directory that is a link to somewhere outside the data root is
	// refused: the upload must fail and the outside directory must not gain a
	// single file.
	if entries, err := os.ReadDir(blobs); err == nil {
		if len(entries) != 0 {
			t.Fatalf("fixture blobs directory is not empty: %v", entries)
		}
		if err := os.Remove(blobs); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, blobs); err != nil {
		t.Fatal(err)
	}
	got := goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if got.Code != 500 {
		t.Fatalf("upload through an out-of-root blobs link: HTTP %d %s", got.Code, got.Body.String())
	}
	if entries := readDirNames(t, outside); !equalNames(entries, []string{"keep.txt"}) {
		t.Fatalf("out-of-root blobs link was written through: %v", entries)
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("refused link upload left %d attachment rows", n)
	}
	if err := os.Remove(blobs); err != nil {
		t.Fatal(err)
	}

	// A link that stays inside the data root is still a linked path and is
	// refused, rather than followed just because it does not escape.
	inside := filepath.Join(dir, "real-blobs")
	if err := os.Mkdir(inside, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real-blobs", blobs); err != nil {
		t.Fatal(err)
	}
	got = goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if got.Code != 500 {
		t.Fatalf("upload through an in-root blobs link: HTTP %d %s", got.Code, got.Body.String())
	}
	if entries := readDirNames(t, inside); len(entries) != 0 {
		t.Fatalf("in-root blobs link was written through: %v", entries)
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("in-root link upload left %d attachment rows", n)
	}
	if err := os.Remove(blobs); err != nil {
		t.Fatal(err)
	}

	// A digest name that is a link to outside content is refused as well: the
	// terminal file is checked as a link, not opened.
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	if err := os.Mkdir(blobs, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(outside, "target.bin")
	if err := os.WriteFile(target, []byte("outside fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(blobs, digest)); err != nil {
		t.Fatal(err)
	}
	got = goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if got.Code != 500 {
		t.Fatalf("upload over a linked digest name: HTTP %d %s", got.Code, got.Body.String())
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "outside fixture" {
		t.Fatalf("linked digest target changed: %q %v", data, err)
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("linked digest upload left %d attachment rows", n)
	}
	if entries := readDirNames(t, blobs); !equalNames(entries, []string{digest}) {
		t.Fatalf("linked digest upload left files in blobs: %v", entries)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("refused link uploads left temp dirs: %v", leftovers)
	}
}

// TestAttachmentUploadReplySurvivesPurgeAfterCommit is the response oracle for
// the commit/reply seam: the task is purged after the upload's COMMIT and
// before the handler replies. The reply must still be the committed record,
// not a read-back that a concurrent purge can turn into a false 404.
func TestAttachmentUploadReplySurvivesPurgeAfterCommit(t *testing.T) {
	dir, task := recordingTaskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	db, _ := openRecordingStore(t, dir, nil)

	body := []byte(uploadPDF + "purge seam probe")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])

	var fired atomic.Bool
	var purgeErr error
	hook := func() {
		if !fired.CompareAndSwap(false, true) {
			return
		}
		_, purgeErr = purgeTasks(context.Background(), db, time.Now(), "t.id=?", task)
	}
	afterCommitHook.Store(&hook)
	t.Cleanup(func() { afterCommitHook.Store(nil) })

	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	got := goUpload(t, web, loginUploadWeb(t, web), task, "scan", bytes.NewReader(body), int64(len(body)))
	if purgeErr != nil {
		t.Fatalf("purge at the commit seam: %v", purgeErr)
	}
	var purged bool
	if err := db.QueryRowContext(t.Context(), `SELECT purged FROM tasks WHERE id=?`, task).Scan(&purged); err != nil {
		t.Fatal(err)
	}
	if !purged {
		t.Fatal("the seam hook did not purge the task")
	}
	if got.Code != 200 {
		t.Fatalf("upload purged after COMMIT: HTTP %d %s", got.Code, got.Body.String())
	}
	reply := decodeJSON(t, got.Body)
	wantName, wantMIME := "scan.pdf", "application/pdf"
	if reply["name"] != wantName || reply["mime"] != wantMIME || reply["preview"] != "pdf" || reply["present"] != true {
		t.Fatalf("reply does not match the committed record: %#v", reply)
	}
	if size, _ := reply["size"].(json.Number); size.String() != strconv.Itoa(len(body)) {
		t.Fatalf("reply size = %#v, want %d", reply["size"], len(body))
	}
	id, _ := reply["id"].(string)
	if id == "" {
		t.Fatalf("reply has no id: %#v", reply)
	}

	// The row and the bytes really were committed even though the task is gone.
	var rowDigest, rowName string
	var rowSize uint64
	if err := db.QueryRowContext(t.Context(), `SELECT sha256, size, name FROM attachments WHERE id=? AND task_id=? AND deleted=0`, id, task).Scan(&rowDigest, &rowSize, &rowName); err != nil {
		t.Fatalf("committed attachment row: %v", err)
	}
	if rowDigest != digest || rowSize != uint64(len(body)) {
		t.Fatalf("committed row = %s %d, want %s %d", rowDigest, rowSize, digest, len(body))
	}
	blob, err := os.ReadFile(filepath.Join(dir, "blobs", digest))
	if err != nil || !bytes.Equal(blob, body) {
		t.Fatalf("published blob: %v", err)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("purge seam upload left temp dirs: %v", leftovers)
	}
}

// TestAttachmentUploadRefusesSameSizeCorruptedBlob is the end-to-end fixture
// for the dedup byte check: a same-length corrupted byte sequence already sits
// under the digest name, so the upload's staged content collides with a name
// whose bytes are wrong. The upload must answer 500, commit no row, leave the
// corrupted file untouched, and leave no staging file behind.
func TestAttachmentUploadRefusesSameSizeCorruptedBlob(t *testing.T) {
	db, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	task := seedUploadTask(t, cli, dir, "corrupted digest target")
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)

	body := []byte(uploadPDF + "corruption fixture body")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	corrupted := append([]byte(nil), body...)
	corrupted[len(corrupted)/2] ^= 0xff
	blobs := filepath.Join(dir, "blobs")
	if err := os.MkdirAll(blobs, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(blobs, digest)
	if err := os.WriteFile(target, corrupted, 0o600); err != nil {
		t.Fatal(err)
	}

	got := goUpload(t, web, cookie, task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if got.Code != 500 {
		t.Fatalf("upload over a same-length corrupted blob: HTTP %d %s", got.Code, got.Body.String())
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("corrupted-dedup upload committed %d attachment rows", n)
	}
	if data, err := os.ReadFile(target); err != nil || !bytes.Equal(data, corrupted) {
		t.Fatalf("corrupted blob was changed: %q %v", data, err)
	}
	if entries := readDirNames(t, blobs); !equalNames(entries, []string{digest}) {
		t.Fatalf("corrupted-dedup upload left files in blobs: %v", entries)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("corrupted-dedup upload left temp dirs: %v", leftovers)
	}
}

func readDirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func equalNames(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}
