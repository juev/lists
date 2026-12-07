package main

import (
	"bytes"
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestListMatchesRustCLI(t *testing.T) {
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
	_, writeErr := db.Exec(`INSERT INTO fields (kind,id,field,value,stamp,dirty) VALUES ('settings','app','keep_done','0','000000000001-0000-aaaaaaaaaaaa',0)`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if writeErr != nil {
		t.Fatal(writeErr)
	}
	want, err := exec.Command(reader, dir, "list").Output()
	if err != nil {
		t.Fatal(err)
	}
	var got bytes.Buffer
	if err := run(t.Context(), &got, []string{dir, "list"}); err != nil {
		t.Fatal(err)
	}
	if got.Len() == 0 || !bytes.Equal(got.Bytes(), want) {
		t.Fatalf("Go:\n%s\nRust:\n%s", got.Bytes(), want)
	}
	missing := t.TempDir()
	if err := run(t.Context(), &got, []string{missing, "list"}); err == nil {
		t.Fatal("missing database accepted")
	}
	if _, err := os.Stat(filepath.Join(missing, "lists.sqlite")); !os.IsNotExist(err) {
		t.Fatalf("read-only list created a database: %v", err)
	}
}
