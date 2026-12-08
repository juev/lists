package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIMicrosoftToDoMatchesRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	ctx := t.Context()
	file := filepath.Join(t.TempDir(), "todo.json")
	body := `[{"id":"default","displayName":"Tasks","wellknownListName":"defaultList","tasks":[
	  {"id":"a","title":"Pay rent","importance":"high","categories":["Home Office"],"body":{"content":"by card"},"dueDateTime":{"dateTime":"2027-01-10T00:00:00.0000000","timeZone":"UTC"},"recurrence":{"pattern":{"type":"absoluteMonthly","interval":2,"dayOfMonth":10}},"checklistItems":[{"id":"check","displayName":"Find statement","isChecked":true}]}]},
	  {"id":"named","displayName":"Household","wellKnownListName":"none","tasks":[
	  {"id":"b","title":"Buy milk","importance":"low","status":"completed","completedDateTime":{"dateTime":"2026-12-01T08:00:00","timeZone":"Some Local Zone"},"recurrence":{"pattern":{"type":"relativeMonthly"}}},
	  {"id":"c","title":"Recycle","recurrence":{"pattern":{"type":"weekly","daysOfWeek":["Sunday","monday","Friday"]}}}]}]`
	legacy, candidate := t.TempDir(), filepath.Join(t.TempDir(), "fresh")
	var out bytes.Buffer
	if err := run(ctx, &out, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	project := func(dir string) string {
		t.Helper()
		db, err := openDatabase(dir, "ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var result string
		if err := db.QueryRow(`SELECT json_group_array(json_array(t.id,t.title,t.notes,t.start,t.due,t.priority,t.eff_parent,l.id,l.name,
			CASE WHEN t.eff_parent IS NULL THEN t.done ELSE cast(t.done IS NOT NULL as text) END,
			json_extract(t.repeat,'$.freq'),json_extract(t.repeat,'$.interval'),json_extract(t.repeat,'$.monthday'),json_extract(t.repeat,'$.weekdays'),
			(SELECT group_concat(tag,',' ORDER BY tag) FROM task_tags WHERE task_id=t.id)) ORDER BY t.id) FROM tasks t JOIN lists l ON l.id=t.eff_list`).Scan(&result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	if err := os.WriteFile(file, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	wantReport, err := exec.CommandContext(ctx, reader, legacy, "import", file).CombinedOutput()
	if err != nil || !bytes.Contains(wantReport, []byte("Microsoft To Do: 1 lists, 4 tasks, 0 attachments")) || !bytes.Contains(wantReport, []byte("1 tasks repeat on a relative pattern")) {
		t.Fatalf("Rust fixture: %v %s", err, wantReport)
	}
	want := project(legacy)
	for _, needle := range []string{`"2027-01-10",3`, `"monthly",2,10`, `"weekly",1,null,[1,5,7]`, `"2026-12-01T08:00"`, `"home-office"`, `"Household"`, `"inbox"`} {
		if !strings.Contains(want, needle) {
			t.Fatalf("Rust fixture missed %s: %s", needle, want)
		}
	}
	for _, input := range []string{body, `{"value":` + body + `}`} {
		if err := os.WriteFile(file, []byte(input), 0600); err != nil {
			t.Fatal(err)
		}
		out.Reset()
		if err := run(ctx, &out, []string{candidate, "import-json", file}); err != nil || !bytes.Equal(out.Bytes(), wantReport) {
			t.Fatalf("Go report: %v %s; Rust: %s", err, &out, wantReport)
		}
		if got := project(candidate); got != want {
			t.Fatalf("Go: %s; Rust: %s", got, want)
		}
	}
}
