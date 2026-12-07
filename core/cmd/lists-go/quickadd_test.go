package main

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIQuickAddMatchesRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the compiled Rust example")
	}
	ctx := t.Context()
	legacy, candidate := t.TempDir(), filepath.Join(t.TempDir(), "fresh")
	if err := run(ctx, io.Discard, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ text, fallback, title, due, tags string }{
		{"Купить молоко к 05.12.2027 в 9:05 !!! #ДОМ #дом @ВХОДЯЩИЕ", "unused-list", "Купить молоко", "2027-12-05T09:05", "дом"},
		{"Сверить 1.2.3.4 31.02 15.1.28 10:00 11:20 ##Работа @Missing_List", "inbox", "Сверить 1.2.3.4 31.02 11:20 @Missing List", "2028-01-15T10:00", "работа"},
	} {
		var out bytes.Buffer
		if err := run(ctx, &out, []string{candidate, "quick-add", tc.text, tc.fallback}); err != nil {
			t.Fatalf("quick-add: %v", err)
		}
		goID := strings.TrimSpace(out.String())
		rustID, err := exec.Command(reader, legacy, "add", tc.text).CombinedOutput()
		if err != nil {
			t.Fatalf("Rust add: %v %s", err, rustID)
		}
		type row struct {
			list, title, due, tags string
			priority               int
		}
		read := func(dir, id string) row {
			t.Helper()
			db, err := openDatabase(dir, "ro")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			var v row
			if err := db.QueryRow(`SELECT list_id,title,due,priority,
				coalesce((SELECT group_concat(tag,',' ORDER BY tag) FROM task_tags WHERE task_id=tasks.id),'')
				FROM tasks WHERE id=?`, id).Scan(&v.list, &v.title, &v.due, &v.priority, &v.tags); err != nil {
				t.Fatal(err)
			}
			return v
		}
		want := read(legacy, strings.TrimSpace(string(rustID)))
		if want.list != "inbox" || want.title != tc.title || want.due != tc.due || want.tags != tc.tags {
			t.Fatalf("Rust fixture did not exercise the intended projection: %+v", want)
		}
		if got := read(candidate, goID); got != want {
			t.Fatalf("Go: %+v; Rust: %+v", got, want)
		}
	}
	cmd := exec.Command(reader, candidate, "list")
	if out, err := cmd.CombinedOutput(); err != nil || !bytes.Contains(out, []byte("2027-12-05T09:05\tКупить молоко")) {
		t.Fatalf("Rust readback: %s %v", out, err)
	}
	if err := run(ctx, io.Discard, []string{candidate, "quick-add", "#tag !!! @Inbox"}); err == nil || !strings.Contains(err.Error(), "title") {
		t.Fatalf("empty task title did not fail: %v", err)
	}
}
