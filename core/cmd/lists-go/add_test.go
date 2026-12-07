package main

import (
	"bytes"
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestCLIAddAppendsTaskWithListDefaults(t *testing.T) {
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
	defer db.Close()
	if _, err := db.Exec(`UPDATE lists SET default_priority=3,default_due=1 WHERE id='inbox'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO fields (kind,id,field,value,stamp,dirty)
		VALUES ('settings','app','new_task_start','3','000000000001-0000-aaaaaaaaaaaa',0)`); err != nil {
		t.Fatal(err)
	}
	var last string
	if err := db.QueryRow(`SELECT max(pos) FROM tasks WHERE eff_list='inbox' AND eff_parent IS NULL`).Scan(&last); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	before := time.Now().Format("2006-01-02")
	if err := run(t.Context(), &out, []string{dir, "add", "inbox", "  Created with Go  "}); err != nil {
		t.Fatal(err)
	}
	id := strings.TrimSuffix(out.String(), "\n")
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) {
		t.Fatalf("not a UUIDv7: %q", id)
	}
	var start, due, pos string
	var priority int
	if err := db.QueryRow(`SELECT start,due,pos,priority FROM tasks WHERE id=? AND eff_list='inbox'`, id).Scan(&start, &due, &pos, &priority); err != nil {
		t.Fatal(err)
	}
	if start != due || (due != before && due != time.Now().Format("2006-01-02")) || pos <= last || priority != 3 {
		t.Fatalf("wrong defaults or order: start=%q due=%q pos=%q after %q priority=%d", start, due, pos, last, priority)
	}
	var dirty int
	if err := db.QueryRow(`SELECT count(*) FROM fields WHERE kind='task' AND id=? AND dirty=1`, id).Scan(&dirty); err != nil || dirty != 6 {
		t.Fatalf("new task register count: %d, %v", dirty, err)
	}
	if output, err := exec.Command(reader, dir, "list").CombinedOutput(); err != nil || strings.Count(string(output), "inbox\t"+due+"\tCreated with Go\n") != 1 {
		t.Fatalf("Rust list: %v\n%s", err, output)
	}
	var countBefore, countAfter int
	if err := db.QueryRow(`SELECT count(*) FROM fields`).Scan(&countBefore); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), &out, []string{dir, "add", "missing-list", "Should not be created"}); err == nil || !strings.Contains(err.Error(), "list") {
		t.Fatalf("missing list: %v", err)
	}
	if _, err := db.Exec(`CREATE TRIGGER reject_created_title BEFORE UPDATE OF title ON tasks BEGIN SELECT RAISE(IGNORE); END`); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), &out, []string{dir, "add", "inbox", "Reject projection"}); err == nil || !strings.Contains(err.Error(), "projection") {
		t.Fatalf("failed projection: %v", err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM fields`).Scan(&countAfter); err != nil || countAfter != countBefore {
		t.Fatalf("failed create changed registers: %d to %d, %v", countBefore, countAfter, err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM tasks WHERE title=''`).Scan(&countAfter); err != nil || countAfter != 0 {
		t.Fatalf("failed create left an empty task row: %d, %v", countAfter, err)
	}
}
