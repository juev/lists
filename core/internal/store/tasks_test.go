package store

import (
	"database/sql"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	_ "github.com/ncruces/go-sqlite3/driver"
)

func TestRenameTaskRoundTripWithRust(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	dir := t.TempDir()
	run := func(command string, args ...string) string {
		t.Helper()
		out, err := exec.Command(command, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v\n%s", filepath.Base(command), err, out)
		}
		return string(out)
	}
	run(demo, dir)
	const old = "Квартальный отчёт"
	const newTitle = "Квартальный отчёт — Go SQLite"
	before := run(reader, dir, "list")
	if strings.Count(before, "\t"+old+"\n") != 1 {
		t.Fatal("missing unique Rust demo task")
	}
	dsn := (&url.URL{Scheme: "file", Path: filepath.Join(dir, "lists.sqlite"), RawQuery: "mode=rw"}).String()
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	var id string
	if err := db.QueryRow(`SELECT id FROM tasks WHERE title=?`, old).Scan(&id); err != nil {
		t.Fatal(err)
	}
	if err := RenameTask(t.Context(), db, id, "  ", time.Now()); err == nil {
		t.Fatal("blank title was accepted")
	}
	if _, err := db.Exec(`CREATE TRIGGER reject_title BEFORE UPDATE OF title ON tasks BEGIN SELECT RAISE(IGNORE); END`); err != nil {
		t.Fatal(err)
	}
	if err := RenameTask(t.Context(), db, id, newTitle, time.Now()); err == nil {
		t.Fatal("failed projection accepted")
	}
	var rolledBack string
	if err := db.QueryRow(`SELECT json_extract(value,'$') FROM fields WHERE kind='task' AND id=? AND field='title'`, id).Scan(&rolledBack); err != nil || rolledBack != old {
		t.Fatalf("register after failed projection = %q, %v", rolledBack, err)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_title`); err != nil {
		t.Fatal(err)
	}
	var wantNotes, wantTags string
	if err := db.QueryRow(`SELECT notes, (SELECT group_concat(tag) FROM (SELECT tag FROM task_tags WHERE task_id=tasks.id ORDER BY tag))
		FROM tasks WHERE id=?`, id).Scan(&wantNotes, &wantTags); err != nil || wantNotes == "" || wantTags == "" {
		t.Fatalf("fixture must have notes and tags: %q, %q, %v", wantNotes, wantTags, err)
	}
	if _, err := db.Exec(`UPDATE tasks SET notes='stale projection', eff_list='stale list' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM task_tags WHERE task_id=?`, id); err != nil {
		t.Fatal(err)
	}
	if err := RenameTask(t.Context(), db, id, "  "+newTitle+"  ", time.Now()); err != nil {
		t.Fatal(err)
	}
	var notes string
	var tags sql.NullString
	if err := db.QueryRow(`SELECT notes, (SELECT group_concat(tag) FROM (SELECT tag FROM task_tags WHERE task_id=tasks.id ORDER BY tag))
		FROM tasks WHERE id=?`, id).Scan(&notes, &tags); err != nil || notes != wantNotes || !tags.Valid || tags.String != wantTags {
		t.Fatalf("projection not rebuilt from registers: notes=%q tags=%v err=%v", notes, tags, err)
	}
	var value string
	var dirty int
	if err := db.QueryRow(`SELECT json_extract(value,'$'),dirty FROM fields WHERE kind='task' AND id=? AND field='title'`, id).Scan(&value, &dirty); err != nil || value != newTitle || dirty != 1 {
		t.Fatalf("new register = %q, dirty=%d, %v", value, dirty, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	after := strings.Split(run(reader, dir, "list"), "\n")
	expected := strings.Split(strings.Replace(before, "\t"+old+"\n", "\t"+newTitle+"\n", 1), "\n")
	slices.Sort(after)
	slices.Sort(expected)
	if !slices.Equal(after, expected) {
		t.Fatal("Rust list changed beyond the single Go rename")
	}
}
