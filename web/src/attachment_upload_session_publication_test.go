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
	"time"
)

// These fixtures pin the publication boundary for a digest that an existing
// row already names: when the bytes are missing, restoring them is a
// publication like any other, so a session that ended while the body was still
// arriving must be rejected before it happens.

// TestUploadLoggedOutMidBodyDoesNotRestoreReferencedBlob: a previous row names
// the digest and its file was removed. A second upload of the same bytes is
// held mid-body, the session logs out, and the upload must answer 401 without
// restoring a single byte: the publication of the existing reference is a
// publication and waits for the session gate.
func TestUploadLoggedOutMidBodyDoesNotRestoreReferencedBlob(t *testing.T) {
	db, cli, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	body := []byte(uploadPDF)

	first := goUpload(t, web, cookie, task, "first.pdf", bytes.NewReader(body), int64(len(body)))
	if first.Code != http.StatusOK {
		t.Fatalf("first upload: HTTP %d %s", first.Code, first.Body.String())
	}
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	if err := os.Remove(filepath.Join(dir, attachmentBlobDir, digest)); err != nil {
		t.Fatalf("remove the referenced blob: %v", err)
	}

	second := seedUploadTask(t, cli, dir, "Second referenced target")
	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() { uploaded <- uploadAsync(web, cookie, second, "late.pdf", gate) }()
	awaitSignal(t, gate.started, "upload never read the body")

	goLogout(t, web, cookie)
	close(gate.release)

	late := awaitReply(t, uploaded, "upload did not finish after the logout")
	if late.Code != http.StatusUnauthorized {
		t.Fatalf("upload after logout: HTTP %d %s, want 401", late.Code, late.Body.String())
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("a rejected upload restored the referenced blob: %v", files)
	}
	if rows := attachmentRows(t, t.Context(), db, second); rows != 0 {
		t.Fatalf("rejected upload committed %d attachment rows", rows)
	}
}

// TestUploadExpiredMidBodyDoesNotRestoreReferencedBlob is the expiry half: the
// login's lifetime runs out while the body is held, and the upload must not
// restore bytes for a session that no longer exists.
func TestUploadExpiredMidBodyDoesNotRestoreReferencedBlob(t *testing.T) {
	previous := sessionTTL
	sessionTTL = 300 * time.Millisecond
	t.Cleanup(func() { sessionTTL = previous })

	db, cli, dir, task := taskStore(t)
	t.Setenv("TMPDIR", t.TempDir())
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	cookie := loginUploadWeb(t, web)
	body := []byte(uploadPDF)

	first := goUpload(t, web, cookie, task, "first.pdf", bytes.NewReader(body), int64(len(body)))
	if first.Code != http.StatusOK {
		t.Fatalf("first upload: HTTP %d %s", first.Code, first.Body.String())
	}
	sum := sha256.Sum256(body)
	digest := hex.EncodeToString(sum[:])
	if err := os.Remove(filepath.Join(dir, attachmentBlobDir, digest)); err != nil {
		t.Fatalf("remove the referenced blob: %v", err)
	}

	second := seedUploadTask(t, cli, dir, "Expiring referenced target")
	gate := &gateReader{data: body, started: make(chan struct{}), release: make(chan struct{})}
	uploaded := make(chan *httptest.ResponseRecorder, 1)
	go func() { uploaded <- uploadAsync(web, cookie, second, "late.pdf", gate) }()
	awaitSignal(t, gate.started, "upload never read the body")

	// The deadline was fixed at login; waiting for it is waiting for the state
	// under test, not a guess at scheduling.
	<-time.After(sessionTTL + 100*time.Millisecond)
	close(gate.release)

	late := awaitReply(t, uploaded, "upload did not finish after the expiry")
	if late.Code != http.StatusUnauthorized {
		t.Fatalf("upload after expiry: HTTP %d %s, want 401", late.Code, late.Body.String())
	}
	if files := blobFiles(t, dir); len(files) != 0 {
		t.Fatalf("expired upload restored the referenced blob: %v", files)
	}
	if rows := attachmentRows(t, t.Context(), db, second); rows != 0 {
		t.Fatalf("expired upload committed %d attachment rows", rows)
	}
}
