package main

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestExchangePlainFolderBlobsWithRust(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the compiled lists example")
	}
	goDir, rustDir, vaultDir := t.TempDir(), t.TempDir(), t.TempDir()
	localTask := strings.TrimSpace(importRust(t, cli, goDir, "add", "Local attachment"))
	importRust(t, cli, goDir, "folder", vaultDir)
	importRust(t, cli, goDir, "sync")
	importRust(t, cli, rustDir, "folder", vaultDir)
	importRust(t, cli, rustDir, "sync")
	remoteTask := strings.TrimSpace(importRust(t, cli, rustDir, "add", "Remote attachment"))
	source := t.TempDir()
	localBody := bytes.Repeat([]byte("go uploader\n"), 8000)
	rustBody := bytes.Repeat([]byte("rust uploader\n"), 9000)
	addFile := func(dir, task, name string, body []byte) string {
		t.Helper()
		file := filepath.Join(source, name)
		if err := os.WriteFile(file, body, 0600); err != nil {
			t.Fatal(err)
		}
		importRust(t, cli, dir, "attach", task, file)
		return fmt.Sprintf("%x", sha256.Sum256(body))
	}
	localDigest := addFile(goDir, localTask, "go.txt", localBody)
	rustDigest := addFile(rustDir, remoteTask, "rust.txt", rustBody)
	importRust(t, cli, rustDir, "sync")
	localRoot := openFolderTestRoot(t, goDir)
	folder := openFolderTestRoot(t, vaultDir)
	db := importOpen(t, goDir)
	if _, err := exchangePlainFolderRegisters(t.Context(), db, folder, time.Now()); err != nil {
		t.Fatal(err)
	}
	remoteFile := filepath.Join(vaultDir, "lists", "blobs", rustDigest[:2], rustDigest)
	remoteBlob := "blobs/" + rustDigest
	corrupt := bytes.Clone(rustBody)
	corrupt[0] ^= 0xff
	if err := os.WriteFile(remoteFile, corrupt, 0600); err != nil {
		t.Fatal(err)
	}
	report, err := exchangePlainFolderBlobs(t.Context(), db, localRoot, folder, 0)
	if err != nil || report.Uploaded != 1 || report.Downloaded != 0 || report.Waiting != 1 ||
		len(report.Problems) != 1 || !strings.Contains(report.Problems[0].Error(), "SHA-256") {
		t.Fatalf("expected one successful upload and one corrupt download: %+v, %v", report, err)
	}
	if _, err := localRoot.Stat(remoteBlob); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("accepted corrupted content: %v", err)
	}
	if err := os.WriteFile(remoteFile, rustBody, 0600); err != nil {
		t.Fatal(err)
	}
	report, err = exchangePlainFolderBlobs(t.Context(), db, localRoot, folder, uint64(len(rustBody))-1)
	if err != nil || report.Downloaded != 0 || report.Waiting != 1 || len(report.Problems) != 1 ||
		!strings.Contains(report.Problems[0].Error(), "file limit") {
		t.Fatalf("download ignored the file limit: %+v, %v", report, err)
	}
	report, err = exchangePlainFolderBlobs(t.Context(), db, localRoot, folder, uint64(len(rustBody)))
	if err != nil || report.Uploaded != 0 || report.Downloaded != 1 || report.Waiting != 0 || len(report.Problems) != 0 {
		t.Fatalf("retry with valid content: %+v, %v", report, err)
	}
	if got := folderTestRead(t, filepath.Join(goDir, remoteBlob)); !bytes.Equal(got, rustBody) {
		t.Fatal("Go saved a different attachment")
	}
	importRust(t, cli, rustDir, "sync")
	if got := folderTestRead(t, filepath.Join(rustDir, "blobs", localDigest)); !bytes.Equal(got, localBody) {
		t.Fatal("Rust received a different attachment")
	}

	localFile := filepath.Join(goDir, "blobs", localDigest)
	uploadedFile := filepath.Join(vaultDir, "lists", "blobs", localDigest[:2], localDigest)
	if n, err := purgeTasks(t.Context(), db, time.Now(), "t.id=?", localTask); err != nil || n != 1 {
		t.Fatalf("purge uploaded task: %d, %v", n, err)
	}
	gap := "lists/log/aaaaaaaaaaaa-0000000001.snap"
	if err := folder.WriteFile(gap, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := exchangePlainFolderRegisters(t.Context(), db, folder, time.Now()); err == nil {
		t.Fatal("accepted a snapshot marker without its snapshot")
	}
	if report, err := exchangePlainFolderBlobs(t.Context(), db, localRoot, folder, 0); err != nil || len(report.Problems) != 0 {
		t.Fatalf("blob pass during an incomplete pull: %+v, %v", report, err)
	}
	for _, file := range []string{localFile, uploadedFile} {
		if got := folderTestRead(t, file); !bytes.Equal(got, localBody) {
			t.Fatalf("partial exchange changed %s", file)
		}
	}
	if err := folder.Remove(gap); err != nil {
		t.Fatal(err)
	}
	if _, err := exchangePlainFolderRegisters(t.Context(), db, folder, time.Now()); err != nil {
		t.Fatal(err)
	}
	importSQL(t, db, `CREATE TRIGGER reject_blob_gone BEFORE INSERT ON fields
		WHEN NEW.kind='blob' BEGIN SELECT RAISE(ABORT, 'gone refused'); END`)
	if _, err := exchangePlainFolderBlobs(t.Context(), db, localRoot, folder, 0); err == nil || !strings.Contains(err.Error(), "gone refused") {
		t.Fatalf("expected an interrupted deletion record: %v", err)
	}
	if _, err := os.Stat(uploadedFile); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("deletion record was attempted before remote unlink: %v", err)
	}
	importSQL(t, db, `DROP TRIGGER reject_blob_gone`)
	if report, err := exchangePlainFolderBlobs(t.Context(), db, localRoot, folder, 0); err != nil || len(report.Problems) != 0 {
		t.Fatalf("blob deletion retry: %+v, %v", report, err)
	}
	if _, err := os.Stat(localFile); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("confirmed deletion kept an unneeded local blob: %v", err)
	}
	if got := syncMergeText(t, db, `SELECT value || ':' || dirty FROM fields WHERE kind='blob' AND id=? AND field='gone'`, localDigest); got != "true:1" {
		t.Fatalf("S48 deletion is not queued as a local register: %q", got)
	}
	if got := folderTestRead(t, filepath.Join(goDir, remoteBlob)); !bytes.Equal(got, rustBody) {
		t.Fatal("cleanup removed content still referenced by a live task")
	}
}
