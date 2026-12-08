package main

import (
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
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
