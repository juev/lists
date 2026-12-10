package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/juev/lists/web/internal/hlc"
)

func TestOpenExistingStoreDoesNotCreateDatabase(t *testing.T) {
	dir := t.TempDir()
	db, err := openExistingStore(t.Context(), dir)
	if err == nil {
		db.Close()
		t.Fatal("openExistingStore accepted a missing database")
	}
	if _, err := os.Stat(filepath.Join(dir, "lists.sqlite")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("unexpected database file: %v", err)
	}
}

// R167: a self-hosted installation can start with an empty volume, and the
// database it creates can be reopened by either implementation.
func TestStandaloneInitializesEmptyStore(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "empty volume")
	binary := buildStandaloneGoWeb(t)
	server := startWebProcess(t, binary, dir, nil)
	session := webLogin(t, t.Context(), server.base, dir)
	const title = "Created without Rust 🌿"
	status, body := webCall(t, t.Context(), server.base, http.MethodPost, "/api/call", session, "",
		`{"op":"quickAdd","scope":"inbox","text":"`+title+`"}`)
	var task struct{ ID, Title string }
	if err := json.Unmarshal(body, &task); err != nil || status != 200 || task.ID == "" || task.Title != title {
		t.Fatalf("new store cannot save a task: HTTP %d: %s (%v)", status, body, err)
	}
	if err := server.stop(); err != nil {
		t.Fatal(err)
	}
	for path, mode := range map[string]fs.FileMode{
		dir: 0700, filepath.Join(dir, "blobs"): 0700, filepath.Join(dir, "lists.sqlite"): 0600,
	} {
		info, err := os.Stat(path)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("unexpected permissions for %s: %v, %v", path, info, err)
		}
	}

	device := func() string {
		t.Helper()
		db, err := openExistingStore(t.Context(), dir)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var mode, schema, derived, device string
		if err := db.QueryRowContext(t.Context(), `SELECT (SELECT journal_mode FROM pragma_journal_mode),
			(SELECT value FROM meta WHERE key='schema_version'), (SELECT value FROM meta WHERE key='derived_version'),
			(SELECT value FROM meta WHERE key='device')`).Scan(&mode, &schema, &derived, &device); err != nil {
			t.Fatal(err)
		}
		if mode != "wal" || schema != "2" || derived != "5" || !hlc.Valid("000000000000-0000-"+device) {
			t.Fatalf("unexpected store metadata: %s %s/%s %q", mode, schema, derived, device)
		}
		return device
	}
	firstDevice := device()

	server = startWebProcess(t, binary, dir, nil)
	session = webLogin(t, t.Context(), server.base, dir)
	status, body = webCall(t, t.Context(), server.base, http.MethodGet, "/api/tasks?scope=inbox", session, "", "")
	var rows []struct{ ID, Title string }
	if err := json.Unmarshal(body, &rows); err != nil || status != 200 || len(rows) != 1 || rows[0] != task {
		t.Fatalf("Go reopen did not preserve the task: HTTP %d: %s (%v)", status, body, err)
	}
	if err := server.stop(); err != nil {
		t.Fatal(err)
	}

	if cli := os.Getenv("LISTS_RUST_READER"); cli != "" {
		reference := t.TempDir()
		if out, err := exec.CommandContext(t.Context(), cli, reference, "list").CombinedOutput(); err != nil {
			t.Fatalf("Rust schema reference: %v: %q", err, out)
		}
		if got, want := schemaDeclarations(t, dir), schemaDeclarations(t, reference); !reflect.DeepEqual(got, want) {
			t.Fatalf("schema before Rust opened the Go store differs: Go %v, Rust %v", got, want)
		}
		out, err := exec.CommandContext(t.Context(), cli, dir, "list").CombinedOutput()
		if err != nil || string(out) != "inbox\t\t"+title+"\n" {
			t.Fatalf("Rust readback: %v: %q", err, out)
		}
		t.Log("Rust read the Go-created task after Go closed the database")
	}
	if got := device(); got != firstDevice {
		t.Fatalf("reopening the database changed the device id: %q to %q", firstDevice, got)
	}
}

func schemaDeclarations(t *testing.T, dir string) []string {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.QueryContext(t.Context(), `SELECT json_array(s.name,p.cid,p.name,p.type,p."notnull",p.dflt_value,p.pk)
		FROM sqlite_schema s, pragma_table_info(s.name) p WHERE s.type='table'
		UNION ALL SELECT json_array('index',name,tbl_name) FROM sqlite_schema WHERE type='index' ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var result []string
	for rows.Next() {
		var declaration string
		if err := rows.Scan(&declaration); err != nil {
			t.Fatal(err)
		}
		result = append(result, declaration)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(result) == 0 {
		t.Fatal("SQLite schema is empty")
	}
	return result
}

func TestInitializeStoreFailureAllowsRetryAndKeepsExistingDatabase(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := initializeStore(ctx, dir); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled initialization: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "blobs" {
		t.Fatalf("initialization left a database or temporary files: %v, %v", entries, err)
	}
	if err := initializeStore(t.Context(), dir); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "lists.sqlite")
	before, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := initializeStore(t.Context(), dir); !errors.Is(err, fs.ErrExist) {
		t.Fatalf("initialization on an existing file: %v", err)
	}
	after, err := os.Stat(file)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("initialization replaced the existing file: %v", err)
	}
}

func TestOpenRustWALDatabase(t *testing.T) {
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	dir := filepath.Join(t.TempDir(), "lists # data")
	const title = "Задача 🌿"
	out, err := exec.CommandContext(t.Context(), cli, dir, "add", title).CombinedOutput()
	if err != nil {
		t.Fatalf("seed Rust database: %v: %s", err, out)
	}
	id := strings.TrimSpace(string(out))
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var mode, got string
	if err := db.QueryRowContext(t.Context(), `PRAGMA journal_mode`).Scan(&mode); err != nil {
		t.Fatal(err)
	}
	if mode != "wal" {
		t.Fatalf("journal mode = %q, want wal", mode)
	}
	if err := db.QueryRowContext(t.Context(), `SELECT title FROM tasks WHERE id=?`, id).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != title {
		t.Fatalf("title = %q, want %q", got, title)
	}
}
