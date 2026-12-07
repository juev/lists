package main

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIFolderAttachmentsExchangeWithRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, candidate, remote := t.TempDir(), filepath.Join(t.TempDir(), "fresh"), t.TempDir()
	rust := func(args ...string) string {
		t.Helper()
		out, err := exec.Command(reader, append([]string{legacy}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return string(out)
	}
	goCLI := func(args ...string) (string, error) {
		var out bytes.Buffer
		err := run(ctx, &out, append([]string{candidate}, args...))
		return out.String(), err
	}
	mustGo := func(args ...string) string {
		t.Helper()
		out, err := goCLI(args...)
		if err != nil {
			t.Fatalf("Go %s: %v\n%s", args[0], err, out)
		}
		return out
	}
	fixture := func(name, content string) (file, digest, remoteFile string) {
		t.Helper()
		file = filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(file, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		digest = fmt.Sprintf("%x", sha256.Sum256([]byte(content)))
		return file, digest, filepath.Join(remote, "lists", "blobs", digest[:2], digest)
	}
	id := strings.TrimSpace(rust("add", "Attachment exchange"))
	first, firstHash, firstRemote := fixture("rust.txt", "stored by Rust")
	rustID := strings.TrimSpace(rust("attach", id, first))
	rust("folder", remote)
	if report := rust("sync"); !strings.Contains(report, "uploaded: 1") {
		t.Fatalf("Rust did not upload attachment bytes: %s", report)
	}
	mustGo("init")
	mustGo("folder-exchange", remote)
	if got := mustGo("files-json", id); !strings.Contains(got, rustID) || !strings.Contains(got, `"present":false`) {
		t.Fatalf("register pass did not receive metadata without bytes: %s", got)
	}
	if err := os.Remove(firstRemote); err != nil {
		t.Fatal(err)
	}
	if got := mustGo("folder-attachments", remote); got != "uploaded: 0, downloaded: 0, waiting: 1\n" {
		t.Fatalf("missing remote blob was not left waiting: %s", got)
	}
	if err := os.WriteFile(firstRemote, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := goCLI("folder-attachments", remote); err == nil || !strings.Contains(err.Error(), "digest") {
		t.Fatalf("content pass did not reject a corrupt remote blob: %v", err)
	}
	if _, err := os.Stat(filepath.Join(candidate, "blobs", firstHash)); !os.IsNotExist(err) {
		t.Fatalf("corrupt blob left a local file: %v", err)
	}
	if err := os.WriteFile(firstRemote, []byte("stored by Rust"), 0600); err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(candidate, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`INSERT INTO meta(key,value) VALUES ('max_file_bytes','4')`); err != nil {
		t.Fatal(err)
	}
	if _, err := goCLI("folder-attachments", remote); err == nil || !strings.Contains(err.Error(), "file limit") {
		t.Fatalf("content pass did not enforce the configured size cap: %v", err)
	}
	if entries, err := os.ReadDir(filepath.Join(candidate, "blobs")); err != nil || len(entries) != 0 {
		t.Fatalf("failed download left a blob or part file: %v %v", entries, err)
	}
	if _, err := db.Exec(`DELETE FROM meta WHERE key='max_file_bytes'`); err != nil {
		t.Fatal(err)
	}
	if got := mustGo("folder-attachments", remote); got != "uploaded: 0, downloaded: 1, waiting: 0\n" {
		t.Fatal(got)
	}
	if got := mustGo("file", id, rustID); got != "stored by Rust" {
		t.Fatal(got)
	}
	second, secondHash, secondRemote := fixture("go.txt", "stored by Go")
	goID := strings.TrimSpace(mustGo("attach", id, second))
	mustGo("folder-exchange", remote)
	if _, err := os.Stat(secondRemote); !os.IsNotExist(err) {
		t.Fatalf("register pass sent blob bytes: %v", err)
	}
	if got := mustGo("folder-attachments", remote); got != "uploaded: 1, downloaded: 0, waiting: 0\n" {
		t.Fatal(got)
	}
	if got := mustGo("folder-attachments", remote); got != "uploaded: 0, downloaded: 0, waiting: 0\n" {
		t.Fatalf("repeated content pass did work: %s", got)
	}
	if report := rust("sync"); !strings.Contains(report, "downloaded: 1") {
		t.Fatalf("Rust did not get Go content: %s", report)
	}
	if got := rust("files", id); !strings.Contains(got, goID+"\tgo.txt\t") {
		t.Fatalf("Rust did not read Go metadata: %s", got)
	}
	if got, err := os.ReadFile(filepath.Join(legacy, "blobs", secondHash)); err != nil || string(got) != "stored by Go" {
		t.Fatalf("Rust blob disagrees: %q %v", got, err)
	}
}
