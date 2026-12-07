package store

import (
	"database/sql"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAllTasksKeepDoneMatchesRust(t *testing.T) {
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
	for _, c := range []struct {
		setting, name string
		contains      bool
	}{
		{`0`, "disabled", false}, {`"300s"`, "seconds", true}, {`5`, "legacy minutes", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			now := time.Now()
			if _, err := db.Exec(`INSERT INTO fields (kind,id,field,value,stamp,dirty)
				VALUES ('settings','app','keep_done',?,'000000000001-0000-aaaaaaaaaaaa',0)
				ON CONFLICT(kind,id,field) DO UPDATE SET value=excluded.value`, c.setting); err != nil {
				t.Fatal(err)
			}
			want, err := exec.Command(reader, dir, "list").CombinedOutput()
			if err != nil {
				t.Fatalf("Rust list: %v\n%s", err, want)
			}
			if strings.Contains(string(want), "Отправить счёт заказчику") != c.contains {
				t.Fatal("Rust did not exercise the expected keep-completed branch")
			}
			tasks, err := AllTasks(t.Context(), db, now)
			if err != nil {
				t.Fatal(err)
			}
			var got strings.Builder
			for _, task := range tasks {
				fmt.Fprintf(&got, "%s\t%s\t%s\n", task.ListID, task.Due.String, task.Title)
			}
			if got.String() != string(want) {
				t.Fatalf("Go:\n%s\nRust:\n%s", got.String(), want)
			}
		})
	}
}

func TestEndOfDayCompletionWindowCrossesDST(t *testing.T) {
	loc, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, time.March, 29, 12, 0, 0, 0, loc)
	window := completionWindow(`"day"`, now)
	from := time.Date(2026, time.March, 28, 23, 0, 0, 0, time.UTC)
	until := from.Add(23*time.Hour - time.Millisecond)
	want := [4]string{fmt.Sprintf("%012x", from.UnixMilli()), fmt.Sprintf("%012x", until.UnixMilli()), "2026-03-29T00:00", "2026-03-29T23:59"}
	if window != want {
		t.Fatalf("window = %v; want %v", window, want)
	}
}
