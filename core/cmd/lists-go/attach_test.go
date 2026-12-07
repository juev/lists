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

func TestCLIAttachRustReadback(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	dir := t.TempDir()
	cmd := exec.Command(demo, dir)
	cmd.Env = append(cmd.Environ(), "TMPDIR="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	db, err := openDatabase(dir, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var task string
	if err := db.QueryRow(`SELECT id FROM tasks WHERE eff_parent IS NULL AND eff_deleted=0 AND id NOT IN (SELECT task_id FROM attachments) LIMIT 1`).Scan(&task); err != nil {
		t.Fatal(err)
	}
	var subtask string
	if err := db.QueryRow(`SELECT t.id FROM tasks t JOIN tasks p ON p.id=t.eff_parent WHERE p.project=0 AND t.eff_deleted=0 LIMIT 1`).Scan(&subtask); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "Report.TXT")
	data := []byte("A Go attachment for Rust\n")
	if err := os.WriteFile(file, data, 0600); err != nil {
		t.Fatal(err)
	}
	digest := fmt.Sprintf("%x", sha256.Sum256(data))
	path := filepath.Join(dir, "blobs", digest)
	apply := func(id string) (string, error) {
		var out bytes.Buffer
		err := run(t.Context(), &out, []string{dir, "attach", id, file})
		return strings.TrimSpace(out.String()), err
	}
	execSQL := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	absent := func(id, reason string) {
		t.Helper()
		if created, err := apply(id); err == nil || !strings.Contains(err.Error(), reason) || created != "" {
			t.Fatalf("expected %q, got %q, %v", reason, created, err)
		}
		entries, err := os.ReadDir(filepath.Dir(path))
		if err != nil || len(entries) != 1 {
			t.Fatalf("failed upload changed the blob directory: %v, %v", entries, err)
		}
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM fields WHERE kind='attachment' AND field='sha256' AND value=?`, `"`+digest+`"`).Scan(&n); err != nil || n != 0 {
			t.Fatalf("failed upload published %d registers: %v", n, err)
		}
	}
	execSQL(`INSERT OR REPLACE INTO meta(key,value) VALUES ('max_file_bytes','3'),('max_task_bytes','0')`)
	absent(task, "file limit")
	execSQL(`UPDATE meta SET value='0' WHERE key='max_file_bytes'`)
	execSQL(`UPDATE meta SET value='3' WHERE key='max_task_bytes'`)
	absent(task, "task limit")
	execSQL(`UPDATE meta SET value='0' WHERE key='max_task_bytes'`)
	absent("missing-task", "no rows")
	absent(subtask, "a subtask has a title only")
	execSQL(`CREATE TRIGGER refuse_attachment BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT,'projection refused'); END`)
	absent(task, "projection refused")
	execSQL(`DROP TRIGGER refuse_attachment`)

	id, err := apply(task)
	if err != nil || id == "" {
		t.Fatalf("Go attach: %q, %v", id, err)
	}
	out, err := exec.Command(reader, dir, "files", task).CombinedOutput()
	if err != nil || !strings.HasPrefix(string(out), id+"\tReport.TXT\t"+path+"\n") {
		t.Fatalf("Rust did not see Go attachment: %v\n%s", err, out)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("blob bytes differ: %v", err)
	}
	var count int
	var mime string
	if err := db.QueryRow(`SELECT count(*),max(CASE WHEN field='mime' THEN value END) FROM fields WHERE kind='attachment' AND id=? AND dirty=1`, id).Scan(&count, &mime); err != nil || count != 5 || mime != `"text/plain"` {
		t.Fatalf("dirty registers: %d, MIME %s, %v", count, mime, err)
	}
	if second, err := apply(task); err != nil || second == "" || second == id {
		t.Fatalf("duplicate bytes should allow a distinct attachment: %q, %v", second, err)
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil || len(entries) != 2 {
		t.Fatalf("duplicate blob or leaked staging file: %v, %v", entries, err)
	}
	corrupt := bytes.Repeat([]byte("x"), len(data))
	if err := os.WriteFile(path, corrupt, 0600); err != nil {
		t.Fatal(err)
	}
	if id, err := apply(task); id != "" || err == nil || !strings.Contains(err.Error(), "does not match its digest") {
		t.Fatalf("corrupt blob was accepted: %q, %v", id, err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, corrupt) {
		t.Fatalf("existing blob was overwritten: %v", err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM attachments WHERE task_id=?`, task).Scan(&count); err != nil || count != 2 {
		t.Fatalf("corrupt blob changed attachment count: %d, %v", count, err)
	}
}
