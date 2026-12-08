package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCLIOmniFocusCSVMatchesRust(t *testing.T) {
	if os.Getenv("LISTS_OMNIFOCUS_TEST_CHILD") == "1" {
		if err := run(context.Background(), os.Stdout, os.Args[3:]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	fixture := filepath.Join("..", "..", "tests", "data", "OmniFocus.csv")
	t.Run("export", func(t *testing.T) {
		checkOmniFocusCSV(t, reader, fixture, "OmniFocus: 1 lists, 64 tasks", "Project 1", "Action 10.1.1.3.2", "2018-11-20T12:00", `Note 10.1 line 1\nNote 10.1 line 2`)
	})
	t.Run("newer columns", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "Work.csv")
		data := "Task ID,Type,Name,Status,Context,Start Date,Planned Date,Completion Date,Duration,Flagged,Tags\n" +
			"1,Inbox,Call back,,Old context,,,,,1,\"Phone, Home\"\n" +
			"2,Project,Garden,dropped,,,,2024-10-04 12:00:00 +01:00,,0,\n" +
			"2.1.2,Action,Buy seeds,,,2024-09-07 07:00:00 +0000,2024-09-08 07:00:00 +0000,,15m,0,Errands\n"
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		checkOmniFocusCSV(t, reader, file, "OmniFocus: 1 lists, 3 tasks", `"Call back","",null,null,null,0,null,0,"inbox",3,"home,phone"`,
			`"Garden","",null,null,"2024-10-04T11:00",1,null,1,"Work"`, `"Buy seeds","","2024-09-07T07:00"`)
	})
}

func checkOmniFocusCSV(t *testing.T, reader, file, report string, samples ...string) {
	t.Helper()
	legacy, candidate := t.TempDir(), filepath.Join(t.TempDir(), "fresh")
	rust := exec.CommandContext(t.Context(), reader, legacy, "import", file)
	rust.Env = append(rust.Environ(), "TZ=UTC")
	wantReport, err := rust.CombinedOutput()
	if err != nil || !bytes.Contains(wantReport, []byte(report)) {
		t.Fatalf("Rust fixture: %v %s", err, wantReport)
	}
	projection := func(dir string) string {
		t.Helper()
		db, err := openDatabase(dir, "ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var result string
		if err := db.QueryRow(`SELECT json_group_array(json_array(t.id,t.title,t.notes,t.start,t.due,
			CASE WHEN t.done>='2025' THEN 'completed at import' ELSE t.done END,t.wont,t.eff_parent,t.project,
			CASE WHEN l.id='inbox' THEN l.id ELSE l.name END,t.priority,
			(SELECT group_concat(tag,',' ORDER BY tag) FROM task_tags WHERE task_id=t.id)) ORDER BY t.eff_parent,t.pos,t.id)
			FROM tasks t JOIN lists l ON l.id=t.eff_list`).Scan(&result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	want := projection(legacy)
	for _, value := range samples {
		if !strings.Contains(want, value) {
			t.Fatalf("missing %q in Rust fixture: %s", value, want)
		}
	}
	if err := run(t.Context(), &bytes.Buffer{}, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		goCLI := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestCLIOmniFocusCSVMatchesRust$", "--", candidate, "import-csv", file)
		goCLI.Env = append(goCLI.Environ(), "TZ=UTC", "LISTS_OMNIFOCUS_TEST_CHILD=1")
		if got, err := goCLI.CombinedOutput(); err != nil || !bytes.Equal(got, wantReport) {
			t.Fatalf("Go import: %v %s; Rust: %s", err, got, wantReport)
		}
		if got := projection(candidate); got != want {
			for i := 0; i < min(len(got), len(want)); i++ {
				if got[i] != want[i] {
					t.Fatalf("Go: %s; Rust: %s (offset %d)", got[max(0, i-80):min(len(got), i+240)], want[max(0, i-80):min(len(want), i+240)], i)
				}
			}
			t.Fatalf("Go and Rust projection lengths differ: %d vs %d", len(got), len(want))
		}
	}
}
