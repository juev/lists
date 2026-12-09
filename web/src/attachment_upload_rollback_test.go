package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	sqlite3 "github.com/ncruces/go-sqlite3"
)

// TestFreshUploadPublishesOnlyAfterItsLastStatement pins the ownership order
// for a digest no attachment refers to. A trigger at the attachment's sha256
// field asks a SQL function whether blobs/<digest> is already on disk and then
// RAISE(ROLLBACK)s, which aborts the whole transaction and releases the SQLite
// writer lock at once. The fresh blob must not exist yet at that statement:
// were it published before, the upload's cleanup could unlink it after the
// rollback released the lock, and a Go writer that acquired the lock meanwhile
// could commit a reference to bytes that then disappear. Nothing may be left
// in the database or on disk.
func TestFreshUploadPublishesOnlyAfterItsLastStatement(t *testing.T) {
	_, cli, dir, _ := taskStore(t)
	temp := t.TempDir()
	t.Setenv("TMPDIR", temp)
	task := seedUploadTask(t, cli, dir, "statement rollback target")

	body := []byte(uploadPDF + "statement rollback probe")
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	blob := filepath.Join(dir, "blobs", digest)

	var published atomic.Bool
	var probes atomic.Int64
	db, _ := openRecordingStore(t, dir, func(c *sqlite3.Conn) error {
		return c.CreateFunction("lists_blob_present", 0, sqlite3.INNOCUOUS, func(_ sqlite3.Context, _ ...sqlite3.Value) {
			probes.Add(1)
			if _, err := os.Lstat(blob); err == nil {
				published.Store(true)
			}
		})
	})
	encoded, err := json.Marshal(digest)
	if err != nil {
		t.Fatal(err)
	}
	trigger := `CREATE TRIGGER rollback_after_sha256 BEFORE INSERT ON fields
		WHEN NEW.kind='attachment' AND NEW.field='sha256' AND NEW.value='` + string(encoded) + `'
		BEGIN SELECT lists_blob_present(); SELECT RAISE(ROLLBACK, 'injected statement rollback'); END`
	if _, err := db.ExecContext(t.Context(), trigger); err != nil {
		t.Fatal(err)
	}

	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	got := goUpload(t, web, loginUploadWeb(t, web), task, "example.pdf", bytes.NewReader(body), int64(len(body)))
	if got.Code != http.StatusInternalServerError {
		t.Fatalf("upload with statement rollback: HTTP %d %s", got.Code, got.Body.String())
	}
	if probes.Load() != 1 {
		t.Fatalf("the rollback probe ran %d times, want once at the sha256 statement", probes.Load())
	}
	if published.Load() {
		t.Fatal("fresh blob was published before the attachment's last statement; a later rollback would release the writer lock and its cleanup could remove bytes another writer keeps")
	}
	if n := attachmentRows(t, t.Context(), db, task); n != 0 {
		t.Fatalf("statement rollback left %d attachment rows", n)
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("statement rollback left blobs: %v", files)
	}
	if leftovers := uploadTempDirs(t, temp); len(leftovers) != 0 {
		t.Fatalf("statement rollback left temp dirs: %v", leftovers)
	}
	var integrity string
	if err := db.QueryRowContext(t.Context(), `PRAGMA integrity_check`).Scan(&integrity); err != nil {
		t.Fatal(err)
	}
	if integrity != "ok" {
		t.Fatalf("SQLite integrity = %q", integrity)
	}
}
