package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLITodoistCSVMatchesRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	ctx := t.Context()
	file := filepath.Join(t.TempDir(), "Roadmap.csv")
	csv := "\ufeffTYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,DATE\r\n" +
		"section,Launch\r\n\r\n" +
		"task,Ship @Release,\"Quoted, description\",1,1,2027-12-01\r\n" +
		"note,\"keep\r\nthis note\"\r\n" +
		"task,Follow up,,3,2,\r\n" +
		"section,Next\r\n" +
		"task,Check later,,4,1,every fortnight\r\n"
	if err := os.WriteFile(file, []byte(csv), 0600); err != nil {
		t.Fatal(err)
	}
	legacy, candidate := t.TempDir(), filepath.Join(t.TempDir(), "fresh")
	expected, err := exec.CommandContext(ctx, reader, legacy, "import", file).CombinedOutput()
	if err != nil || !bytes.Contains(expected, []byte("Todoist: 1 lists, 3 tasks, 0 attachments")) || !bytes.Contains(expected, []byte("1 tasks had a date")) {
		t.Fatalf("Rust fixture: %v %s", err, expected)
	}
	var out bytes.Buffer
	if err := run(ctx, &out, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, &out, []string{candidate, "import-csv", file}); err != nil || !bytes.Equal(out.Bytes(), expected) {
		t.Fatalf("Go import: %v %s; Rust: %s", err, &out, expected)
	}
	projection := func(dir string) string {
		t.Helper()
		db, err := openDatabase(dir, "ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var json string
		if err := db.QueryRow(`SELECT json_group_array(json_array(t.id,t.title,t.notes,t.due,t.priority,t.eff_parent,l.name,t.pos,(SELECT group_concat(tag,',' ORDER BY tag) FROM task_tags WHERE task_id=t.id)) ORDER BY t.id) FROM tasks t JOIN lists l ON l.id=t.eff_list`).Scan(&json); err != nil {
			t.Fatal(err)
		}
		return json
	}
	want := projection(legacy)
	if !strings.Contains(want, `Quoted, description\nkeep\r\nthis note`) || !strings.Contains(want, `Todoist date: every fortnight`) || !strings.Contains(want, `"2027-12-01",3`) || !strings.Contains(want, `"release"`) {
		t.Fatalf("incomplete Rust fixture: %s", want)
	}
	if got := projection(candidate); got != want {
		t.Fatalf("Go: %s; Rust: %s", got, want)
	}
	if err := os.WriteFile(file, []byte("TYPE,CONTENT\ntask,Changed\ntask,\"unterminated"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := run(ctx, &out, []string{candidate, "import-csv", file}); err == nil || !strings.Contains(err.Error(), "parse error") {
		t.Fatalf("invalid CSV did not fail safely: %v", err)
	}
	if got := projection(candidate); got != want {
		t.Fatalf("invalid CSV changed the imported data: %s", got)
	}
}
