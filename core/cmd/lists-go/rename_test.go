package main

import (
	"bytes"
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIRenameWritesARegisterReadableByRust(t *testing.T) {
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
	var id string
	err = db.QueryRow(`SELECT id FROM tasks WHERE title='Квартальный отчёт'`).Scan(&id)
	if closeErr := db.Close(); closeErr != nil || err != nil {
		t.Fatalf("fixture: %v, %v", err, closeErr)
	}
	if err := run(t.Context(), &bytes.Buffer{}, []string{dir, "rename", id, "  Go CLI — проверка  "}); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(reader, dir, "list").CombinedOutput()
	if err != nil || strings.Count(string(out), "	Go CLI — проверка\n") != 1 || strings.Contains(string(out), "	Квартальный отчёт\n") {
		t.Fatalf("Rust readback: %v\n%s", err, out)
	}
	db, err = sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`UPDATE meta SET value='999' WHERE key='schema_version'`); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), &bytes.Buffer{}, []string{dir, "rename", id, "Unexpected mutation"}); err == nil {
		t.Fatal("rename accepted an unsupported schema")
	}
	var title string
	if err := db.QueryRow("SELECT title FROM tasks WHERE id=?", id).Scan(&title); err != nil || title != "Go CLI — проверка" {
		t.Fatalf("unsupported schema was changed: %q, %v", title, err)
	}
}
