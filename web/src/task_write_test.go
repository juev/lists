package main

import (
	"database/sql"
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func taskStore(t *testing.T) (db *sql.DB, cli, dir, id string) {
	t.Helper()
	cli = os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir = t.TempDir()
	if out, err := exec.CommandContext(t.Context(), cli, dir, "add", "Keep this task").CombinedOutput(); err != nil {
		t.Fatalf("seed other task: %v: %s", err, out)
	}
	out, err := exec.CommandContext(t.Context(), cli, dir, "add", "Original title").CombinedOutput()
	if err != nil {
		t.Fatalf("seed task: %v: %s", err, out)
	}
	id = strings.TrimSpace(string(out))
	db, err = openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return
}

func titleRegister(t *testing.T, db *sql.DB, id string) (title, stamp string, dirty bool) {
	t.Helper()
	var raw string
	if err := db.QueryRowContext(t.Context(), `SELECT value, stamp, dirty FROM fields WHERE kind='task' AND id=? AND field='title'`, id).Scan(&raw, &stamp, &dirty); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(raw), &title); err != nil {
		t.Fatal(err)
	}
	return
}

func TestRenameTaskIsReadableByRust(t *testing.T) {
	db, cli, dir, id := taskStore(t)
	_, before, _ := titleRegister(t, db, id)
	const title = `Новая задача "🌿"`
	if err := renameTask(t.Context(), db, id, "  "+title+"\n", time.UnixMilli(1)); err != nil {
		t.Fatal(err)
	}
	got, stamp, dirty := titleRegister(t, db, id)
	if got != title || stamp <= before || !dirty {
		t.Fatalf("title register = %q, %s, dirty=%t; previous stamp %s", got, stamp, dirty, before)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	out, err := exec.CommandContext(t.Context(), cli, dir, "list").CombinedOutput()
	if err != nil || string(out) != "inbox\t\tKeep this task\ninbox\t\t"+title+"\n" {
		t.Fatalf("Rust readback: %v: %q", err, out)
	}
}

func TestRenameTaskRejectsUnknownSchema(t *testing.T) {
	db, _, _, id := taskStore(t)
	title, stamp, dirty := titleRegister(t, db, id)
	if _, err := db.ExecContext(t.Context(), `UPDATE meta SET value='999' WHERE key='schema_version'`); err != nil {
		t.Fatal(err)
	}
	err := renameTask(t.Context(), db, id, "Wrong schema", time.UnixMilli(1))
	if err == nil || !strings.Contains(err.Error(), "unsupported data schema") {
		t.Fatalf("rename error = %v, want schema refusal", err)
	}
	got, gotStamp, gotDirty := titleRegister(t, db, id)
	if got != title || gotStamp != stamp || gotDirty != dirty {
		t.Fatalf("failed rename changed the title register: %q %s dirty=%t", got, gotStamp, gotDirty)
	}
}

func TestRenameTaskRollsBackRegisterOnProjectionError(t *testing.T) {
	db, _, _, id := taskStore(t)
	title, stamp, dirty := titleRegister(t, db, id)
	if _, err := db.ExecContext(t.Context(), `CREATE TRIGGER no_title BEFORE UPDATE OF title ON tasks BEGIN SELECT RAISE(ABORT, 'projection refused'); END`); err != nil {
		t.Fatal(err)
	}
	err := renameTask(t.Context(), db, id, "Must not be stored", time.UnixMilli(1))
	if err == nil || !strings.Contains(err.Error(), "projection refused") {
		t.Fatalf("rename error = %v, want projection refusal", err)
	}
	got, gotStamp, gotDirty := titleRegister(t, db, id)
	if got != title || gotStamp != stamp || gotDirty != dirty {
		t.Fatalf("failed rename changed the title register: %q %s dirty=%t", got, gotStamp, gotDirty)
	}
}
