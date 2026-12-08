package main

import (
	"bytes"
	"database/sql"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIThingsImportsFromWALWithoutChangingSource(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "main.sqlite")
	base, err := os.ReadFile(filepath.Join("..", "..", "tests", "data", "things.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, base, 0600); err != nil {
		t.Fatal(err)
	}
	uri := url.URL{Scheme: "file", Path: file, RawQuery: "mode=rw"}
	db, err := sql.Open("sqlite3", uri.String())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL;
		PRAGMA wal_autocheckpoint=0;
		INSERT INTO TMTask (uuid,type,status,trashed,title,start,"index",creationDate) VALUES
		('gone-project',1,0,1,'Gone project',1,0,0),('gone-heading',2,0,0,'Gone heading',1,0,0),
		('wal-only',0,0,0,'Only in the WAL',1,0,0);
		UPDATE TMTask SET project='gone-project' WHERE uuid='gone-heading';
		INSERT INTO TMTask (uuid,type,status,trashed,title,start,heading,"index",creationDate)
		VALUES ('gone-task',0,0,0,'Gone with its project',1,'gone-heading',0,0);`); err != nil {
		t.Fatal(err)
	}
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	main, wal := read(file), read(file+"-wal")
	if len(wal) <= 32 || bytes.Contains(main, []byte("Only in the WAL")) {
		t.Fatal("fixture did not retain the task in the WAL")
	}
	checkFileImport(t, reader, "import-things", dir, "Things: 3 lists, 27 tasks", `"Only in the WAL"`, `"2026-09-11T13:14"`, `"someday"`, `"2025-09-04T10:30"`, `"monthly",1,null,25`)
	if !bytes.Equal(main, read(file)) || !bytes.Equal(wal, read(file+"-wal")) {
		t.Fatal("an importer changed the source database or WAL")
	}
}

func TestCLIThingsRejectsOtherSQLiteWithoutWrites(t *testing.T) {
	ctx := t.Context()
	candidate := filepath.Join(t.TempDir(), "fresh")
	var out bytes.Buffer
	if err := run(ctx, &out, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(candidate, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	count := func() int {
		t.Helper()
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM fields`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	before := count()
	if err := run(ctx, &out, []string{candidate, "import-things", filepath.Join(candidate, "lists.sqlite")}); err == nil || !strings.Contains(err.Error(), "not from Things 3") {
		t.Fatalf("foreign database not rejected: %v", err)
	}
	if got := count(); got != before || out.Len() != 0 {
		t.Fatalf("failed import changed the store: fields %d → %d, report %q", before, got, &out)
	}
}
