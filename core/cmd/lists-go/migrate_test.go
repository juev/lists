package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIMigratePreservesLegacyRegistersAndBackup(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	ctx := t.Context()
	data := t.TempDir()
	if out, err := exec.CommandContext(ctx, reader, data, "add", "Legacy task").CombinedOutput(); err != nil {
		t.Fatalf("Rust fixture: %v %s", err, out)
	}
	db, err := openDatabase(data, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	read := func(query string) string {
		t.Helper()
		var value string
		if err := db.QueryRow(query).Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	device := read(`SELECT value FROM meta WHERE key='device'`)
	before := read(`SELECT json_group_array(json_array(kind,id,field,value,stamp,dirty) ORDER BY kind,id,field) FROM fields`)
	if _, err := db.Exec(`UPDATE meta SET value='0' WHERE key='schema_version'; DELETE FROM meta WHERE key='derived_version';
		DROP TABLE tasks; DROP TABLE lists; DROP TABLE attachments; DROP TABLE task_tags; DROP TABLE filters;
		ALTER TABLE caldav_items DROP COLUMN synced; ALTER TABLE caldav_calendars DROP COLUMN kept;`); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(data, "backups")
	if err := os.WriteFile(path, []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run(ctx, &out, []string{data, "migrate"}); err == nil || !strings.Contains(err.Error(), "backup") {
		t.Fatalf("blocked migration: %v %q", err, &out)
	}
	if got := read(`SELECT value FROM meta WHERE key='schema_version'`); got != "0" {
		t.Fatalf("version after failed backup is %q", got)
	}
	if got := read(`SELECT count(*) FROM sqlite_schema WHERE name='tasks'`); got != "0" {
		t.Fatalf("migration started without backup: %q", got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := run(ctx, &out, []string{data, "migrate"}); err != nil {
			t.Fatal(err)
		}
	}
	if got := read(`SELECT value FROM meta WHERE key='schema_version'`); got != "2" {
		t.Fatalf("version is %q", got)
	}
	if got := read(`SELECT value FROM meta WHERE key='device'`); got != device {
		t.Fatalf("changed device ID")
	}
	if got := read(`SELECT json_group_array(json_array(kind,id,field,value,stamp,dirty) ORDER BY kind,id,field) FROM fields`); got != before {
		t.Fatalf("changed registers")
	}
	if got := read(`SELECT title FROM tasks`); got != "Legacy task" {
		t.Fatalf("rebuilt title %q", got)
	}
	if got := read(`SELECT count(*) FROM pragma_table_info('caldav_items') WHERE name='synced'`); got != "1" {
		t.Fatal("missing CalDAV column")
	}
	entries, err := os.ReadDir(path)
	if err != nil || len(entries) != 1 {
		t.Fatalf("backup count: %v %v", entries, err)
	}
	fresh := t.TempDir()
	if got, err := exec.CommandContext(ctx, reader, fresh, "restore-backup", filepath.Join(path, entries[0].Name())).CombinedOutput(); err != nil {
		t.Fatalf("Rust restore: %v %s", err, got)
	}
	if got, err := exec.CommandContext(ctx, reader, fresh, "list").CombinedOutput(); err != nil || !bytes.Contains(got, []byte("Legacy task")) {
		t.Fatalf("Rust restore readback: %v %s", err, got)
	}
}

func TestCLIMigrateRotatesOrdinaryBackups(t *testing.T) {
	ctx := t.Context()
	data := filepath.Join(t.TempDir(), "store")
	var out bytes.Buffer
	for _, args := range [][]string{{data, "init"}, {data, "quick-add", "Keep me"}} {
		if err := run(ctx, &out, args); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(data, "backups")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for i := range 5 {
		name := fmt.Sprintf("Lists_(2020-01-01-00_00_0%d).listsbackup", i)
		if err := run(ctx, &out, []string{data, "backup", filepath.Join(dir, name)}); err != nil {
			t.Fatal(err)
		}
	}
	unrelated := filepath.Join(dir, "other.listsbackup")
	if err := os.WriteFile(unrelated, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(data, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`DELETE FROM meta WHERE key='schema_version'`); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, &out, []string{data, "migrate"}); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 6 {
		t.Fatalf("wanted five backups and one unrelated file: %v %v", entries, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "Lists_(2020-01-01-00_00_00).listsbackup")); !os.IsNotExist(err) {
		t.Fatalf("oldest backup not rotated: %v", err)
	}
	if got, err := os.ReadFile(unrelated); err != nil || string(got) != "keep" {
		t.Fatalf("unrelated file changed: %v %q", err, got)
	}
}

func TestCLIMigrateDoesNotBackUpEmptyOrLaterSchema(t *testing.T) {
	for _, fixture := range []struct{ stored, after string }{{"0", "2"}, {"7", "7"}} {
		t.Run(fixture.stored, func(t *testing.T) {
			ctx := t.Context()
			data := filepath.Join(t.TempDir(), "store")
			var out bytes.Buffer
			if err := run(ctx, &out, []string{data, "init"}); err != nil {
				t.Fatal(err)
			}
			if fixture.stored == "7" {
				if err := run(ctx, &out, []string{data, "quick-add", "Future data"}); err != nil {
					t.Fatal(err)
				}
			}
			db, err := openDatabase(data, "rw")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec(`UPDATE meta SET value=? WHERE key='schema_version'`, fixture.stored); err != nil {
				t.Fatal(err)
			}
			if err := run(ctx, &out, []string{data, "migrate"}); err != nil {
				t.Fatal(err)
			}
			var version string
			if err := db.QueryRow(`SELECT value FROM meta WHERE key='schema_version'`).Scan(&version); err != nil || version != fixture.after {
				t.Fatalf("schema version after migration: %q, %v", version, err)
			}
			if _, err := os.Stat(filepath.Join(data, "backups")); !os.IsNotExist(err) {
				t.Fatalf("unexpected backup directory: %v", err)
			}
		})
	}
}
