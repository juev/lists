package main

import (
	"database/sql"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestCLINoteMatchesRustReadbackAndRejectsSubtasks(t *testing.T) {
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
	var id, child string
	if err := db.QueryRow(`SELECT p.id,c.id FROM tasks p JOIN tasks c ON c.eff_parent=p.id
		WHERE p.title='Квартальный отчёт' ORDER BY c.id LIMIT 1`).Scan(&id, &child); err != nil {
		t.Fatal(err)
	}
	for _, note := range []string{"  ## Пример\nТекст  ", ""} {
		if err := run(t.Context(), io.Discard, []string{dir, "note", id, note}); err != nil {
			t.Fatal(err)
		}
		if out, err := exec.Command(reader, dir, "note", id).CombinedOutput(); err != nil || string(out) != strconv.Quote(note)+"\n" {
			t.Fatalf("Rust notes: %v, %s", err, out)
		}
		var value string
		var dirty bool
		if err := db.QueryRow(`SELECT json_extract(value,'$'),dirty FROM fields WHERE kind='task' AND id=? AND field='notes'`, id).Scan(&value, &dirty); err != nil || value != note || !dirty {
			t.Fatalf("notes register: %v, %q, dirty=%v", err, value, dirty)
		}
	}
	if err := run(t.Context(), io.Discard, []string{dir, "note", child, "not allowed"}); err == nil || !strings.Contains(err.Error(), "subtask") {
		t.Fatalf("Go unexpectedly accepted subtask notes: %v", err)
	}
	if out, err := exec.Command(reader, dir, "note", child, "not allowed").CombinedOutput(); err == nil || !strings.Contains(string(out), "subtask") {
		t.Fatalf("Rust unexpectedly accepted subtask notes: %v, %s", err, out)
	}
	var changed int
	if err := db.QueryRow(`SELECT count(*) FROM fields WHERE kind='task' AND id=? AND field='notes' AND json_extract(value,'$')='not allowed'`, child).Scan(&changed); err != nil || changed != 0 {
		t.Fatalf("rejected notes changed a register: %v, %d", err, changed)
	}
}
