package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIReadsRustAttachmentAndRejectsNonBlobPaths(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	dir := t.TempDir()
	if out, err := exec.Command(demo, dir).CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	db, err := sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var task, id, sha string
	if err := db.QueryRow(`SELECT task_id,id,sha256 FROM attachments WHERE deleted=0`).Scan(&task, &id, &sha); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(reader, dir, "files", task).CombinedOutput()
	if err != nil {
		t.Fatalf("Rust files: %v\n%s", err, out)
	}
	line := strings.SplitN(string(out), "\n", 2)[0]
	columns := strings.Split(line, "\t")
	if len(columns) != 3 || columns[0] != id {
		t.Fatalf("unexpected Rust attachment listing: %s", out)
	}
	want, err := os.ReadFile(columns[2])
	if err != nil || len(want) == 0 {
		t.Fatalf("Rust attachment payload: %v", err)
	}
	var got bytes.Buffer
	if err := run(t.Context(), &got, []string{dir, "files-json", task}); err != nil {
		t.Fatal(err)
	}
	var files []struct {
		ID, Name, MIME string
		Size           uint64
		Present        bool
	}
	if err := json.Unmarshal(got.Bytes(), &files); err != nil || len(files) != 1 || files[0].ID != id || files[0].Name != columns[1] || files[0].MIME != "text/plain" || files[0].Size != uint64(len(want)) || !files[0].Present {
		t.Fatalf("Go attachment metadata: %+v, %v", files, err)
	}
	got.Reset()
	if err := run(t.Context(), &got, []string{dir, "file", task, id}); err != nil || !bytes.Equal(got.Bytes(), want) {
		t.Fatalf("Go attachment payload differs from Rust: %v", err)
	}
	image := filepath.Join(t.TempDir(), "Image")
	if err := os.WriteFile(image, []byte{0xff, 0xd8, 0xff, 0xe0, 0, 2}, 0600); err != nil {
		t.Fatal(err)
	}
	added, err := exec.Command(reader, dir, "attach", task, image).CombinedOutput()
	if err != nil {
		t.Fatalf("Rust attach image: %v\n%s", err, added)
	}
	imageID := strings.TrimSpace(string(added))
	rustFiles, err := exec.Command(reader, dir, "files", task).CombinedOutput()
	if err != nil || !strings.Contains(string(rustFiles), imageID+"	Image.jpg	") {
		t.Fatalf("Rust did not recognize the image fixture: %v\n%s", err, rustFiles)
	}
	got.Reset()
	if err := run(t.Context(), &got, []string{dir, "files-json", task}); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(got.Bytes(), &files); err != nil || len(files) != 2 {
		t.Fatalf("Go attachment list: %v, %+v", err, files)
	}
	matched := false
	for _, file := range files {
		if file.ID == imageID {
			matched = file.Name == "Image.jpg" && file.MIME == "image/jpeg" && file.Present
		}
	}
	if !matched {
		t.Fatal("Go did not infer the extensionless Rust attachment's type")
	}
	reject := func(taskID string) {
		t.Helper()
		got.Reset()
		if err := run(t.Context(), &got, []string{dir, "file", taskID, id}); err == nil || got.Len() != 0 {
			t.Fatalf("unexpected attachment content: %d bytes, %v", got.Len(), err)
		}
	}
	reject("other-task")
	if _, err := db.Exec(`UPDATE attachments SET sha256='../lists.sqlite' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	reject(task)
	if _, err := db.Exec(`UPDATE attachments SET sha256=? WHERE id=?`, sha, id); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "private-fixture")
	if err := os.WriteFile(outside, []byte("outside blob root"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(columns[2]); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, columns[2]); err != nil {
		t.Fatal(err)
	}
	reject(task)
}
