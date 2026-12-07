package main

import (
	"bytes"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIRestoresRustBackupBeforeChangingState(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	ctx := t.Context()
	source, dest := t.TempDir(), t.TempDir()
	cmd := exec.Command(demo, source)
	cmd.Env = append(cmd.Environ(), "TMPDIR="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	rust := func(dir string, args ...string) string {
		t.Helper()
		out, err := exec.Command(reader, append([]string{dir}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust %s: %v\n%s", args[0], err, out)
		}
		return string(out)
	}
	archive := strings.TrimSpace(rust(source, "backup"))
	rust(dest, "add", "The state before restore")
	before := rust(dest, "list")
	if !strings.Contains(before, "The state before restore") {
		t.Fatal("missing pre-restore task")
	}
	db, err := openDatabase(dest, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var oldDevice string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&oldDevice); err != nil {
		t.Fatal(err)
	}
	invalid := filepath.Join(t.TempDir(), "invalid.listsbackup")
	if err := os.WriteFile(invalid, []byte("not a backup"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, io.Discard, []string{dest, "restore-backup", invalid}); err == nil || !strings.Contains(err.Error(), "not a Lists backup") {
		t.Fatalf("invalid archive did not fail validation: %v", err)
	}
	if after := rust(dest, "list"); after != before {
		t.Fatal("refused archive changed destination")
	}
	if err := run(ctx, io.Discard, []string{dest, "restore-backup", archive}); err != nil {
		t.Fatal(err)
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	uri := url.URL{Scheme: "file", Path: filepath.Join(source, "lists.sqlite"), RawQuery: "mode=ro"}
	if _, err := conn.ExecContext(ctx, `ATTACH DATABASE ? AS reference`, uri.String()); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"tasks", "task_tags", "lists", "attachments", "filters"} {
		var mismatch bool
		query := fmt.Sprintf(`SELECT EXISTS (SELECT * FROM main.%[1]s EXCEPT SELECT * FROM reference.%[1]s)
			OR EXISTS (SELECT * FROM reference.%[1]s EXCEPT SELECT * FROM main.%[1]s)`, table)
		if err := conn.QueryRowContext(ctx, query).Scan(&mismatch); err != nil || mismatch {
			t.Fatalf("Go projection %s differs before Rust opens it: %v, %v", table, mismatch, err)
		}
	}
	conn.Close()
	if want, got := rust(source, "list"), rust(dest, "list"); want == "" || got != want {
		t.Fatalf("Rust independently read different restored tasks: %s != %s", got, want)
	}
	var newDevice string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&newDevice); err != nil || len(newDevice) != 12 || newDevice == oldDevice {
		t.Fatalf("device identity did not rotate: %v", err)
	}
	var total, dirty int
	if err := db.QueryRow(`SELECT count(*), coalesce(sum(dirty),0) FROM fields`).Scan(&total, &dirty); err != nil || total == 0 || total != dirty {
		t.Fatalf("restored registers not dirty: %d / %d, %v", dirty, total, err)
	}
	var digest string
	if err := db.QueryRow(`SELECT sha256 FROM attachments WHERE deleted=0`).Scan(&digest); err != nil {
		t.Fatal(err)
	}
	want, err := os.ReadFile(filepath.Join(source, "blobs", digest))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(dest, "blobs", digest)); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("restored content differs: %v", err)
	}
	backups, err := filepath.Glob(filepath.Join(dest, "backups", "*.listsbackup"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("missing safety archive: %v, %v", backups, err)
	}
	rollback := t.TempDir()
	rust(rollback, "restore-backup", backups[0])
	if got := rust(rollback, "list"); got != before {
		t.Fatalf("safety archive did not recover pre-restore tasks: %s", got)
	}
	rust(dest, "folder", t.TempDir())
	if err := run(ctx, io.Discard, []string{dest, "restore-backup", archive}); err == nil || !strings.Contains(err.Error(), "requires sync to be off") {
		t.Fatalf("restore allowed a configured sync destination: %v", err)
	}
}

func TestCLIRestoreClearsLegacySubtaskExtras(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	ctx := t.Context()
	source, dest := t.TempDir(), t.TempDir()
	cmd := exec.Command(demo, source)
	cmd.Env = append(cmd.Environ(), "TMPDIR="+t.TempDir())
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	if out, err := exec.Command(reader, dest, "list").CombinedOutput(); err != nil {
		t.Fatalf("Rust init: %v\n%s", err, out)
	}
	db, err := openDatabase(source, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var task, file string
	if err := db.QueryRow(`SELECT t.id,(SELECT id FROM attachments LIMIT 1) FROM tasks t JOIN tasks p ON p.id=t.eff_parent
		WHERE p.project=0 LIMIT 1`).Scan(&task, &file); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT OR REPLACE INTO fields(kind,id,field,value,stamp,dirty)
		VALUES ('task',?1,'notes','"legacy note"','ffffffff0000-0000-aaaaaaaaaaaa',1),
		       ('attachment',?2,'task',json_quote(?1),'ffffffff0000-0001-aaaaaaaaaaaa',1)`, task, file); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "old.listsbackup")
	for _, args := range [][]string{{source, "backup", path}, {dest, "restore-backup", path}} {
		if err := run(ctx, io.Discard, args); err != nil {
			t.Fatal(err)
		}
	}
	fresh, err := openDatabase(dest, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	var note string
	var deleted bool
	if err := fresh.QueryRow(`SELECT t.notes,a.deleted FROM tasks t JOIN attachments a ON a.task_id=t.id WHERE t.id=? AND a.id=?`, task, file).Scan(&note, &deleted); err != nil || note != "" || !deleted {
		t.Fatalf("restored subtask kept a legacy note or live file: %q %t (%v)", note, !deleted, err)
	}
	var n int
	if err := fresh.QueryRow(`SELECT count(*) FROM fields WHERE dirty=1 AND ((kind='task' AND id=? AND field='notes' AND value='null')
		OR (kind='attachment' AND id=? AND field='deleted' AND value='true'))`, task, file).Scan(&n); err != nil || n != 2 {
		t.Fatalf("legacy repair not recorded as dirty registers: %d %v", n, err)
	}
}
