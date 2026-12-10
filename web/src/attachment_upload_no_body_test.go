package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// emptyAttachmentDigest is the digest name an empty upload publishes under.
func emptyAttachmentDigest() string {
	sum := sha256.Sum256(nil)
	return hex.EncodeToString(sum[:])
}

// TestUploadNoBodySkipsReadDeadlineAndKeepsEmptyAttachment pins the canonical
// empty body: http.NoBody is already at EOF, so the upload must not re-arm the
// connection's read deadline for it, and the empty upload must still publish
// its empty blob, attachment row and undo entry. The injected setter failure
// would turn the predecessor into a 500 that stores nothing.
func TestUploadNoBodySkipsReadDeadlineAndKeepsEmptyAttachment(t *testing.T) {
	db, dir, task, tmp := deadlineUploadFixture(t)
	w := &deadlineWriter{
		ResponseRecorder: httptest.NewRecorder(),
		readErrs:         []error{errReadDeadline},
	}
	recorded := 0
	uploadWithWriter(t, w, db, dir, task, http.NoBody, 0, &recorded)

	if w.readCalls != 0 {
		t.Fatalf("http.NoBody read deadline setters called %d times, want none", w.readCalls)
	}
	if w.Code != http.StatusOK {
		t.Fatalf("empty upload: HTTP %d %s, want 200", w.Code, w.Body.String())
	}
	if recorded != 1 {
		t.Fatalf("empty upload recorded %d undo entries, want 1", recorded)
	}
	files := blobFiles(t, dir)
	if len(files) != 1 {
		t.Fatalf("empty upload left %d blobs, want 1: %v", len(files), files)
	}
	want := emptyAttachmentDigest()
	if files[0] != want {
		t.Fatalf("empty upload blob = %q, want %q", files[0], want)
	}
	content, err := os.ReadFile(filepath.Join(dir, "blobs", files[0]))
	if err != nil {
		t.Fatal(err)
	}
	if len(content) != 0 {
		t.Fatalf("empty upload blob holds %d bytes, want 0", len(content))
	}
	var size int64
	var digest string
	if err := db.QueryRowContext(t.Context(), `SELECT size, sha256 FROM attachments
		WHERE task_id=? AND deleted=0`, task).Scan(&size, &digest); err != nil {
		t.Fatalf("read empty attachment row: %v", err)
	}
	if size != 0 || digest != want {
		t.Fatalf("empty attachment row = size %d digest %q, want size 0 digest %q", size, digest, want)
	}
	if left := uploadTempDirs(t, tmp); len(left) != 0 {
		t.Fatalf("empty upload left temporary directories: %v", left)
	}
}

// TestUploadNonNoBodyStillRearmsReadDeadline is the control: only the
// canonical sentinel is exempt. A zero-length stream that is not http.NoBody
// still arms the setter and fails closed when it cannot, and a non-empty body
// still arms it once per piece.
func TestUploadNonNoBodyStillRearmsReadDeadline(t *testing.T) {
	t.Run("zero-length stream fails with a failed setter", func(t *testing.T) {
		db, dir, task, tmp := deadlineUploadFixture(t)
		w := &deadlineWriter{
			ResponseRecorder: httptest.NewRecorder(),
			readErrs:         []error{errReadDeadline},
		}
		recorded := 0
		uploadWithWriter(t, w, db, dir, task, bytes.NewReader(nil), 0, &recorded)

		if w.readCalls != 1 {
			t.Fatalf("zero-length stream read deadline setters called %d times, want 1", w.readCalls)
		}
		if w.Code != http.StatusInternalServerError {
			t.Fatalf("failed read deadline: HTTP %d %s, want 500", w.Code, w.Body.String())
		}
		requireUploadStoredNothing(t, db, dir, tmp, task, recorded)
	})

	t.Run("non-empty body arms the setter", func(t *testing.T) {
		db, dir, task, _ := deadlineUploadFixture(t)
		data := []byte("%PDF-1.4\nnonempty deadline control\n")
		w := &deadlineWriter{ResponseRecorder: httptest.NewRecorder()}
		recorded := 0
		uploadWithWriter(t, w, db, dir, task, bytes.NewReader(data), int64(len(data)), &recorded)

		if w.readCalls < 1 {
			t.Fatalf("non-empty body read deadline setters called %d times, want at least 1", w.readCalls)
		}
		if w.Code != http.StatusOK {
			t.Fatalf("non-empty upload: HTTP %d %s, want 200", w.Code, w.Body.String())
		}
		if recorded != 1 {
			t.Fatalf("non-empty upload recorded %d undo entries, want 1", recorded)
		}
		if files := blobFiles(t, dir); len(files) != 1 {
			t.Fatalf("non-empty upload left %d blobs, want 1: %v", len(files), files)
		}
	})
}
