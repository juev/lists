package main

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

func TestCLIMoveTaskPreservesProjectAndSubtaskRules(t *testing.T) {
	dir, call := listFixture(t)
	file := filepath.Join(t.TempDir(), "tasks.json")
	if err := os.WriteFile(file, []byte(`{"format":"lists","version":1,"lists":[{"id":"a","name":"A"}],"tasks":[{"id":"p","list":"a","title":"Project","project":true},{"id":"a","list":"a","parent":"p","title":"Existing"},{"id":"b","title":"Moving"},{"id":"c","title":"With child"},{"id":"d","parent":"c","title":"Subtask"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	call("import-json", file)
	type task struct {
		ID, Title, List string
		Parent          *string
	}
	decode := func(raw []byte) []task {
		t.Helper()
		var data struct{ Tasks []task }
		if err := json.Unmarshal(raw, &data); err != nil {
			t.Fatal(err)
		}
		return data.Tasks
	}
	ids := map[string]task{}
	for _, task := range decode([]byte(call("export-json"))) {
		ids[task.Title] = task
	}
	p, a, b, c, d := ids["Project"], ids["Existing"], ids["Moving"], ids["With child"], ids["Subtask"]
	if a.Parent == nil || *a.Parent != p.ID || d.Parent == nil || *d.Parent != c.ID || p.List == b.List {
		t.Fatalf("invalid starting tree: %+v", ids)
	}
	call("move-task", b.ID, "parent:"+p.ID, a.ID)
	check := func(parent, list string) {
		t.Helper()
		got := decode([]byte(call("export-json")))
		found := false
		for _, row := range got {
			if row.ID != b.ID {
				continue
			}
			found = true
			if row.List != list || (parent == "" && row.Parent != nil) || (parent != "" && (row.Parent == nil || *row.Parent != parent)) {
				t.Fatalf("wrong location: %+v", row)
			}
		}
		if !found {
			t.Fatal("moved task missing from the export")
		}
		if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
			path := filepath.Join(t.TempDir(), "export.json")
			if out, err := exec.CommandContext(t.Context(), reader, dir, "export-json", path).CombinedOutput(); err != nil {
				t.Fatalf("Rust export: %v\n%s", err, out)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if want := decode(raw); !reflect.DeepEqual(got, want) {
				t.Fatalf("Go/Rust exports differ: %v vs %v", got, want)
			}
		}
	}
	check(p.ID, p.List)
	db, err := openDatabase(dir, "ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	position := func(id string) string {
		t.Helper()
		var pos string
		if err := db.QueryRow(`SELECT pos FROM tasks WHERE id=?`, id).Scan(&pos); err != nil {
			t.Fatal(err)
		}
		return pos
	}
	if position(b.ID) <= position(a.ID) {
		t.Fatal("move did not place the task after its sibling")
	}
	call("move-task", b.ID, "parent:"+p.ID)
	if position(b.ID) >= position(a.ID) {
		t.Fatal("move did not place the task before its sibling")
	}
	before := decode([]byte(call("export-json")))
	for _, args := range [][]string{{d.ID, "list:inbox"}, {p.ID, "parent:" + p.ID}, {c.ID, "parent:" + p.ID}, {b.ID, "parent:" + c.ID}, {b.ID, "list:missing"}} {
		if err := run(t.Context(), io.Discard, append([]string{dir, "move-task"}, args...)); err == nil {
			t.Fatalf("allowed invalid move %v", args)
		}
	}
	if got := decode([]byte(call("export-json"))); !reflect.DeepEqual(got, before) {
		t.Fatal("rejected moves changed the task tree")
	}
	call("move-task", b.ID, "list:inbox")
	check("", "inbox")
}
