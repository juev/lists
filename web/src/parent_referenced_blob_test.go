package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFailedUploadPreservesBlobReferencedByAnotherAttachment(t *testing.T) {
	db, cli, dir, original := taskStore(t)
	other := seedUploadTask(t, cli, dir, "Second attachment target")
	ctx, base := rustTaskServer(t, dir)
	status, originalFile := rustUpload(t, ctx, base, original, "example.pdf", []byte(uploadPDF))
	if status != http.StatusOK {
		t.Fatalf("seed upload status: %d", status)
	}
	files := blobFiles(t, dir)
	if len(files) != 1 {
		t.Fatalf("expected one blob after seed, got %d", len(files))
	}
	path := filepath.Join(dir, "blobs", files[0])
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `CREATE TRIGGER fail_upload BEFORE INSERT ON fields WHEN NEW.kind='attachment' BEGIN SELECT RAISE(ABORT, 'injected attachment failure'); END`); err != nil {
		t.Fatal(err)
	}
	if status, _ := rustUpload(t, ctx, base, other, "example.pdf", []byte(uploadPDF)); status != http.StatusInternalServerError {
		t.Fatalf("Rust failed-write status: %d", status)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != uploadPDF {
		t.Fatalf("Rust did not retain already referenced bytes: %v", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	web := webRoutes("test", db, dir, "fixture-only", false, fixtureLimits())
	got := goUpload(t, web, loginUploadWeb(t, web), other, "example.pdf", strings.NewReader(uploadPDF), int64(len(uploadPDF)))
	if got.Code != http.StatusInternalServerError {
		t.Fatalf("Go failed-write status: %d", got.Code)
	}
	if count := attachmentRows(t, t.Context(), db, other); count != 0 {
		t.Fatalf("failed upload committed %d attachments", count)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != uploadPDF {
		t.Fatalf("Go discarded the bytes referenced by existing attachment %v: %v", originalFile["id"], err)
	}
}
