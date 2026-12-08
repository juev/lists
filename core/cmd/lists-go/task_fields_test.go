package main

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLIRepeatRemembersMonthlyAnchor(t *testing.T) {
	dir, call := listFixture(t)
	id := call("add", "inbox", "Month end")
	call("start", id, "2099-01-30")
	call("due", id, "2099-01-31T10:15")
	call("repeat", id, `{"freq":"monthly","interval":0}`)
	row := taskExport(t, dir, call("export-json"), id)
	want := map[string]any{"freq": "monthly", "interval": float64(1), "monthday": float64(31), "from_done": false}
	if !reflect.DeepEqual(row["repeat"], want) {
		t.Fatalf("monthly rule: got %v, want %v", row["repeat"], want)
	}
	for _, invalid := range []string{`{"freq":"weekly"}`, `{"freq":"unknown","interval":1}`, `{"freq":"daily","interval":-1}`, `null`} {
		if err := run(t.Context(), io.Discard, []string{dir, "repeat", id, invalid}); err == nil {
			t.Fatalf("accepted invalid repeat rule: %s", invalid)
		}
	}
	if got := taskExport(t, dir, call("export-json"), id)["repeat"]; !reflect.DeepEqual(got, want) {
		t.Fatalf("rejected edit changed repeat to %v", got)
	}
	call("repeat", id, "")
	if got := taskExport(t, dir, call("export-json"), id)["repeat"]; got != nil {
		t.Fatalf("repeat was not cleared: %v", got)
	}
}

func TestCLITagsRoundTripThroughRust(t *testing.T) {
	dir, call := listFixture(t)
	id := call("add", "inbox", "Tagged")
	long := strings.Repeat("я", 98)
	for _, tag := range []string{" ##ПЛАН ", "#İΣ", long} {
		call("tag-add", id, tag)
	}
	for _, tag := range []string{"", "two words", long + "я"} {
		if err := run(t.Context(), io.Discard, []string{dir, "tag-add", id, tag}); err == nil {
			t.Fatalf("accepted invalid tag %q", tag)
		}
	}
	check := func(want []any) {
		t.Helper()
		if got := taskExport(t, dir, call("export-json"), id)["tags"]; !reflect.DeepEqual(got, want) {
			t.Fatalf("tags: %v, want %v", got, want)
		}
	}
	check([]any{"i\u0307ς", "план", long})
	filter := call("filter-add", "Unicode tag", `{"tags":["#İΣ"]}`)
	if got := call("list-json", "filter:"+filter); !strings.Contains(got, id) {
		t.Fatalf("tag was not found through the saved filter: %s", got)
	}
	call("tag-remove", id, "#ПЛАН")
	check([]any{"i\u0307ς", long})
}

func TestCLIRemindChecksDateBeforeWriting(t *testing.T) {
	dir, call := listFixture(t)
	id := call("add", "inbox", "Remind me")
	call("remind", id, "2096-02-29T10:15")
	for _, date := range []string{"2099-02-29", "2096-02-29T24:00", "2096-02-29T10:15Z"} {
		if err := run(t.Context(), io.Discard, []string{dir, "remind", id, date}); err == nil {
			t.Fatalf("accepted invalid local reminder %q", date)
		}
	}
	if got := taskExport(t, dir, call("export-json"), id)["remind"]; got != "2096-02-29T10:15" {
		t.Fatalf("reminder: %v", got)
	}
	call("remind", id, "")
	if got := taskExport(t, dir, call("export-json"), id)["remind"]; got != nil {
		t.Fatalf("reminder was not cleared: %v", got)
	}
}

func taskExport(t *testing.T, dir, goExport, id string) map[string]any {
	t.Helper()
	decode := func(raw []byte) map[string]any {
		t.Helper()
		var data struct{ Tasks []map[string]any }
		if err := json.Unmarshal(raw, &data); err != nil {
			t.Fatal(err)
		}
		for _, row := range data.Tasks {
			if row["id"] == id {
				return row
			}
		}
		t.Fatalf("task %s missing from export", id)
		return nil
	}
	got := decode([]byte(goExport))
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
			t.Fatalf("Go export differs from Rust: %v vs %v", got, want)
		}
	}
	return got
}
