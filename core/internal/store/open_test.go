package store

import (
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenTasksMatchesRustAllAfterCompletionWindow(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	dir := t.TempDir()
	if out, err := exec.Command(demo, dir).CombinedOutput(); err != nil {
		t.Fatalf("Rust demo: %v\n%s", err, out)
	}
	dsn := url.URL{Scheme: "file", Path: filepath.Join(dir, "lists.sqlite"), RawQuery: "mode=rw"}
	db, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	// Avoid sleeping out Rust's keep-completed window; only the fixture's completed rows are aged.
	if _, err := db.Exec(`UPDATE tasks SET done_stamp='000000000001-0000-aaaaaaaaaaaa' WHERE done IS NOT NULL`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE lists SET archived=1 WHERE name='Дом'`); err != nil {
		t.Fatal(err)
	}
	dsn.RawQuery = "mode=ro"
	ro, err := sql.Open("sqlite3", dsn.String())
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	var got strings.Builder
	tasks, err := OpenTasks(t.Context(), ro)
	if err != nil {
		t.Fatal(err)
	}
	for _, task := range tasks {
		if task.ID == "" {
			t.Fatal("task without ID")
		}
		fmt.Fprintf(&got, "%s\t%s\t%s\n", task.ListID, task.Due.String, task.Title)
	}
	want, err := exec.Command(reader, dir, "list").CombinedOutput()
	if err != nil {
		t.Fatalf("Rust list: %v\n%s", err, want)
	}
	if len(tasks) == 0 || !strings.Contains(string(want), "Квартальный отчёт") || strings.Contains(string(want), "Полить цветы") || got.String() != string(want) {
		t.Fatalf("Go:\n%s\nRust:\n%s", got.String(), want)
	}
}
