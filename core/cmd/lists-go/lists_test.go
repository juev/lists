package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIListAddRustReadback(t *testing.T) {
	dir, call := listFixture(t)
	first := call("list-add", "  First  ")
	second := call("list-add", "Second")
	if first == "" || second == "" || first == second {
		t.Fatalf("invalid list IDs %q, %q", first, second)
	}
	if err := run(t.Context(), io.Discard, []string{dir, "list-add", "  "}); err == nil || !strings.Contains(err.Error(), "list name is empty") {
		t.Fatalf("blank list name: %v", err)
	}
	for _, lists := range listExports(t, dir, call("export-json")) {
		if len(lists) != 3 || lists[0]["id"] != "inbox" || lists[1]["id"] != first || lists[1]["name"] != "First" || lists[2]["id"] != second || lists[2]["name"] != "Second" {
			t.Fatalf("unexpected lists: %+v", lists)
		}
	}
}

func TestCLIListEditRustReadback(t *testing.T) {
	dir, call := listFixture(t)
	id := call("list-add", "First")
	for _, edit := range [][2]string{{"name", " Renamed "}, {"icon", "star"}, {"color", "#123456"}, {"sort", "due"}, {"archived", "true"}, {"show_done", "true"}, {"default_priority", "3"}, {"default_due", "true"}} {
		call("list-set", id, edit[0], edit[1])
	}
	for _, invalid := range [][]string{{id, "name", " "}, {id, "sort", "date"}, {id, "default_priority", "4"}, {id, "deleted", "true"}, {"inbox", "archived", "true"}, {"missing", "name", "Ghost"}} {
		if err := run(t.Context(), io.Discard, append([]string{dir, "list-set"}, invalid...)); err == nil {
			t.Fatalf("accepted invalid list edit: %v", invalid)
		}
	}
	want := map[string]any{"id": id, "name": "Renamed", "icon": "star", "color": "#123456", "sort": "due", "archived": true, "showDone": true, "defaultPriority": "high", "defaultDueToday": true}
	for _, lists := range listExports(t, dir, call("export-json", id), id) {
		if len(lists) != 1 || !reflect.DeepEqual(lists[0], want) {
			t.Fatalf("unexpected list export: %+v", lists)
		}
	}
}

func TestCLIListMoveRustReadback(t *testing.T) {
	dir, call := listFixture(t)
	a, b, c := call("list-add", "A"), call("list-add", "B"), call("list-add", "C")
	check := func(want ...string) {
		t.Helper()
		for _, lists := range listExports(t, dir, call("export-json")) {
			var ids []string
			for _, list := range lists {
				ids = append(ids, list["id"].(string))
			}
			if !reflect.DeepEqual(ids, want) {
				t.Fatalf("got order %v, want %v", ids, want)
			}
		}
	}
	call("list-move", c, a)
	check("inbox", a, c, b)
	call("list-move", a, b)
	check("inbox", c, b, a)
	call("list-move", b, "missing")
	check("inbox", b, c, a)
	call("list-move", a)
	check("inbox", a, b, c)
	if err := run(t.Context(), io.Discard, []string{dir, "list-move", "inbox", c}); err == nil {
		t.Fatal("allowed moving the inbox")
	}
}

func TestCLIListDeleteTrashesTreeAtomically(t *testing.T) {
	dir, call := listFixture(t)
	fixture := filepath.Join(t.TempDir(), "lists.json")
	if err := os.WriteFile(fixture, []byte(`{"format":"lists","version":1,"lists":[{"id":"a","name":"Delete me"}],"tasks":[{"id":"p","list":"a","title":"Project","project":true},{"id":"c","list":"a","parent":"p","title":"Child"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	call("import-json", fixture)
	call("add", "inbox", "Keep me")
	exports := listExports(t, dir, call("export-json"))
	if len(exports[0]) != 2 {
		t.Fatalf("missing imported list: %v", exports[0])
	}
	id := exports[0][1]["id"].(string)
	db, err := openDatabase(dir, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TRIGGER reject_list_delete BEFORE INSERT ON fields WHEN NEW.kind='list' AND NEW.field='deleted' BEGIN SELECT RAISE(ABORT,'blocked list deletion'); END`); err != nil {
		t.Fatal(err)
	}
	if err := run(t.Context(), io.Discard, []string{dir, "list-delete", id}); err == nil || !strings.Contains(err.Error(), "blocked list deletion") {
		t.Fatalf("did not reach list tombstone: %v", err)
	}
	var tombstones int
	if err := db.QueryRow(`SELECT count(*) FROM fields WHERE kind='task' AND field='deleted' AND value='true'`).Scan(&tombstones); err != nil || tombstones != 0 {
		t.Fatalf("partial task deletions: %d, %v", tombstones, err)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_list_delete`); err != nil {
		t.Fatal(err)
	}
	call("list-delete", id)
	if err := run(t.Context(), io.Discard, []string{dir, "list-delete", "inbox"}); err == nil {
		t.Fatal("allowed deleting the inbox")
	}
	for _, lists := range listExports(t, dir, call("export-json")) {
		if len(lists) != 1 || lists[0]["id"] != "inbox" {
			t.Fatalf("unexpected lists after deletion: %v", lists)
		}
	}
	for title, want := range map[string][2]bool{"Project": {true, true}, "Child": {false, true}, "Keep me": {false, false}} {
		var got [2]bool
		if err := db.QueryRow(`SELECT deleted,eff_deleted FROM tasks WHERE title=?`, title).Scan(&got[0], &got[1]); err != nil || got != want {
			t.Fatalf("%s: deleted/eff_deleted=%v, want %v (%v)", title, got, want, err)
		}
	}
}

func listFixture(t *testing.T) (string, func(...string) string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "data")
	call := func(args ...string) string {
		t.Helper()
		var out bytes.Buffer
		if err := run(t.Context(), &out, append([]string{dir}, args...)); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		return strings.TrimSpace(out.String())
	}
	call("init")
	return dir, call
}

func listExports(t *testing.T, dir, goExport string, args ...string) [][]map[string]any {
	t.Helper()
	decode := func(raw []byte) []map[string]any {
		t.Helper()
		var data struct{ Lists []map[string]any }
		if err := json.Unmarshal(raw, &data); err != nil {
			t.Fatal(err)
		}
		return data.Lists
	}
	exports := [][]map[string]any{decode([]byte(goExport))}
	if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
		path := filepath.Join(t.TempDir(), "export.json")
		if out, err := exec.CommandContext(t.Context(), reader, append([]string{dir, "export-json", path}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("Rust export: %v\n%s", err, out)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		exports = append(exports, decode(raw))
	}
	return exports
}
