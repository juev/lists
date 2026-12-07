package sqlite_test

import (
	"bytes"
	"database/sql"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	sqlite3 "github.com/ncruces/go-sqlite3"
	_ "github.com/ncruces/go-sqlite3/driver"
)

// This probe writes only into a private copy of the Rust-generated database.
func TestRustFixture(t *testing.T) {
	fixture := os.Getenv("LISTS_RUST_FIXTURE")
	reader := os.Getenv("LISTS_RUST_READER")
	if fixture == "" || reader == "" {
		t.Fatal("set LISTS_RUST_FIXTURE to the closed Rust demo database and LISTS_RUST_READER to the compiled Rust lists example")
	}
	data, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "lists.sqlite")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	readRust := func() []byte {
		t.Helper()
		out, err := exec.Command(reader, filepath.Dir(path), "list").Output()
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(out, []byte("Квартальный отчёт")) {
			t.Fatal("Rust did not load the demo task")
		}
		return out
	}
	before := readRust()
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=rw&_pragma=busy_timeout(0)"}).String()
	open := func() *sql.DB {
		t.Helper()
		db, err := sql.Open("sqlite3", dsn)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := db.Close(); err != nil {
				t.Error(err)
			}
		})
		return db
	}
	a, b := open(), open()
	check := func(db *sql.DB, query, want string) {
		t.Helper()
		var got string
		if err := db.QueryRow(query).Scan(&got); err != nil || got != want {
			t.Fatalf("%s: got %q, %v; want %q", query, got, err, want)
		}
	}
	check(a, "PRAGMA integrity_check", "ok")
	check(a, "PRAGMA journal_mode", "wal")
	check(a, "SELECT value FROM meta WHERE key='schema_version'", "2")
	check(a, "SELECT title FROM tasks WHERE title='Квартальный отчёт'", "Квартальный отчёт")

	tx, err := a.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := tx.Rollback(); err != nil && !errors.Is(err, sql.ErrTxDone) {
			t.Error(err)
		}
	}()
	const write = "INSERT INTO meta (key,value) VALUES ('probe:go-migration','written')"
	if _, err := tx.Exec(write); err != nil {
		t.Fatal(err)
	}
	check(b, "SELECT count(*) FROM meta WHERE key='probe:go-migration'", "0")
	if _, err := b.Exec(write); !errors.Is(err, sqlite3.BUSY) {
		t.Fatalf("concurrent writer: got %v; want SQLITE_BUSY", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	check(b, "SELECT value FROM meta WHERE key='probe:go-migration'", "written")
	if !bytes.Equal(before, readRust()) {
		t.Fatal("Rust's task projection changed after the Go metadata write")
	}
}
