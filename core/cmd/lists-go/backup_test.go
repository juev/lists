package main

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIRustRestoresGoBackup(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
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
	db, err := openDatabase(source, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var id string
	if err := db.QueryRow(`SELECT id FROM tasks WHERE eff_parent IS NULL AND eff_deleted=0 ORDER BY id LIMIT 1`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), io.Discard, []string{source, "rename", id, "Committed while WAL is still open"}); err != nil {
		t.Fatal(err)
	}
	if wal, err := os.Stat(filepath.Join(source, "lists.sqlite-wal")); err != nil || wal.Size() <= 32 {
		t.Fatalf("fixture has no WAL frames: %v, %v", wal, err)
	}
	reference := strings.TrimSpace(rust(source, "backup"))
	archive := filepath.Join(t.TempDir(), "go.listsbackup")
	if err := run(t.Context(), io.Discard, []string{source, "backup", archive}); err != nil {
		t.Fatal(err)
	}
	stat, err := os.Stat(archive)
	if err != nil || stat.Mode().Perm()&0077 != 0 {
		t.Fatalf("backup is not private: %v, %v", stat, err)
	}
	original, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), io.Discard, []string{source, "backup", archive}); err == nil {
		t.Fatal("Go backup replaced an existing target")
	}
	if got, err := os.ReadFile(archive); err != nil || !bytes.Equal(got, original) {
		t.Fatalf("Go backup modified an existing archive: %v", err)
	}
	readArchive := func(path string) (map[string]int, map[string][]byte) {
		t.Helper()
		z, err := zip.OpenReader(path)
		if err != nil {
			t.Fatal(err)
		}
		defer z.Close()
		var metadata map[string]json.RawMessage
		files := map[string][]byte{}
		for _, f := range z.File {
			r, err := f.Open()
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(r)
			r.Close()
			if err != nil {
				t.Fatal(err)
			}
			switch f.Name {
			case "lists.sqlite":
				file := filepath.Join(t.TempDir(), "snapshot.sqlite")
				if err := os.WriteFile(file, data, 0600); err != nil {
					t.Fatal(err)
				}
				db, err := sql.Open("sqlite3", file)
				if err != nil {
					t.Fatal(err)
				}
				defer db.Close()
				var count int
				if err := db.QueryRow(`SELECT count(*) FROM sqlite_schema WHERE type='table' AND name<>'fields'`).Scan(&count); err != nil || count != 0 {
					t.Fatalf("snapshot includes non-register tables: %d, %v", count, err)
				}
			case "manifest.json":
				if err := json.Unmarshal(data, &metadata); err != nil {
					t.Fatal(err)
				}
			default:
				files[f.Name] = data
			}
		}
		counts := map[string]int{}
		for _, key := range []string{"format", "fields", "blobs"} {
			var count int
			if err := json.Unmarshal(metadata[key], &count); err != nil || count <= 0 {
				t.Fatalf("invalid manifest %s=%d: %v", key, count, err)
			}
			counts[key] = count
		}
		return counts, files
	}
	wantCounts, wantFiles := readArchive(reference)
	gotCounts, gotFiles := readArchive(archive)
	if len(wantFiles) != 1 || !reflect.DeepEqual(gotFiles, wantFiles) || !reflect.DeepEqual(gotCounts, wantCounts) {
		t.Fatalf("Go archive differs from Rust: counts %v vs %v, blob count %d vs %d", gotCounts, wantCounts, len(gotFiles), len(wantFiles))
	}
	rust(dest, "add", "replaced by restored backup")
	rust(dest, "restore-backup", archive)
	if want, got := rust(source, "list"), rust(dest, "list"); !strings.Contains(want, "Committed while WAL is still open") || got != want {
		t.Fatalf("Rust restore differs:\nwant %s\ngot %s", want, got)
	}
	for path, want := range wantFiles {
		if got, err := os.ReadFile(filepath.Join(dest, path)); err != nil || !bytes.Equal(got, want) {
			t.Fatalf("Rust restore lost attachment bytes: %v", err)
		}
	}
}
