package main

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIInitializesStoreWithoutRust(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "new")
	if err := run(ctx, io.Discard, []string{dir, "init"}); err != nil {
		t.Fatal(err)
	}
	for path, mode := range map[string]os.FileMode{dir: 0700, filepath.Join(dir, "blobs"): 0700, filepath.Join(dir, "lists.sqlite"): 0600} {
		if st, err := os.Stat(path); err != nil || st.Mode().Perm() != mode {
			t.Fatalf("unexpected mode on path: %v %v", st, err)
		}
	}
	var got bytes.Buffer
	if err := run(ctx, &got, []string{dir, "add", "inbox", "Created without Rust"}); err != nil || strings.TrimSpace(got.String()) == "" {
		t.Fatalf("new store is not writable: %q %v", &got, err)
	}
	if err := run(ctx, io.Discard, []string{dir, "init"}); err == nil || !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("existing database not refused: %v", err)
	}
	db, err := openDatabase(dir, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var device, journal string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&device); err != nil || len(device) != 12 {
		t.Fatalf("no compatible device identity: %v", err)
	}
	if err := db.QueryRow(`PRAGMA journal_mode`).Scan(&journal); err != nil || journal != "wal" {
		t.Fatalf("journal mode: %q %v", journal, err)
	}
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		return
	}
	reference := t.TempDir()
	if out, err := exec.Command(reader, reference, "list").CombinedOutput(); err != nil {
		t.Fatalf("Rust schema reference: %v %q", err, out)
	}
	// Schema text can be laid out differently; compare the columns and indexes that SQLite sees.
	metadata := func(dir string) []string {
		t.Helper()
		db, err := openDatabase(dir, "ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		rows, err := db.Query(`SELECT json_array(s.name,p.cid,p.name,p.type,p."notnull",p.dflt_value,p.pk)
			FROM sqlite_schema s, pragma_table_info(s.name) p WHERE s.type='table'
			UNION ALL SELECT json_array('index',name,tbl_name) FROM sqlite_schema WHERE type='index' ORDER BY 1`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var result []string
		for rows.Next() {
			var row string
			if err := rows.Scan(&row); err != nil {
				t.Fatal(err)
			}
			result = append(result, row)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return result
	}
	if got, want := metadata(dir), metadata(reference); len(want) == 0 || !reflect.DeepEqual(got, want) {
		t.Fatalf("Go and Rust fresh schemas differ: %d vs %d declarations", len(got), len(want))
	} else {
		t.Logf("compared %d schema declarations before Rust opened the Go store", len(got))
	}
	if out, err := exec.Command(reader, dir, "list").CombinedOutput(); err != nil || string(out) != "inbox		Created without Rust\n" {
		t.Fatalf("Rust did not open the Go store: %v %q", err, out)
	}
	var same string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='device'`).Scan(&same); err != nil || same != device {
		t.Fatalf("Rust did not preserve device identity: %v", err)
	}
}
