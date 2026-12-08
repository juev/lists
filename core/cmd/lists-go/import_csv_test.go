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
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	fixture := filepath.Join("..", "..", "tests", "data", "OmniFocus.csv")
	t.Run("export", func(t *testing.T) {
		checkFileImport(t, reader, "import-csv", fixture, "OmniFocus: 1 lists, 64 tasks", "Project 1", "Action 10.1.1.3.2", "2018-11-20T12:00", `Note 10.1 line 1\nNote 10.1 line 2`)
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
		checkFileImport(t, reader, "import-csv", file, "OmniFocus: 1 lists, 3 tasks", `"Call back","",null,null,null,0,null,0,"inbox",3,"home,phone"`,
			`"Garden","",null,null,"2024-10-04T11:00",1,null,1,"Work"`, `"Buy seeds","","2024-09-07T07:00"`)
	})
}

func TestCLITickTickCSVMatchesRust(t *testing.T) {
	reader := os.Getenv("LISTS_RUST_READER")
	if reader == "" {
		t.Skip("set LISTS_RUST_READER to the Rust CLI")
	}
	checkFileImport(t, reader, "import-csv", filepath.Join("..", "..", "tests", "data", "ticktick-backup.csv"), "TickTick: 7 lists, 22 tasks",
		`"Task 2","",null,"2024-08-06","2024-08-13T05:10"`, `"2024-08-05T22:00"`, `"weekly",1,[1,3,5]`, `"monthly",1`,
		`"Task 12","Note 12 line 1","2026-06-07T04:30","2026-06-07T06:30"`, `"2026-06-07T04:00"`, `"Item 4.6"`)
	file := filepath.Join(t.TempDir(), "ticktick-old.csv")
	data := "\ufeff\"Version: 7.1\"\n\"Status:\n0 Normal\"\nFolder Name,List Name,Title,Kind,Content,Repeat,Status,Completed Time,taskId,Order\n" +
		",Home,Pack,CHECKLIST,\"Before leaving\n▪Passport\n▫Tickets\",FREQ=HOURLY;INTERVAL=2,0,2024-04-22T12:00:00+0000,1,170141183460469231731687303715884105727\n" +
		",Home,Water,TEXT,,FREQ=MONTHLY;INTERVAL=2;BYDAY=-1FR;COUNT=5;UNTIL=20281210,0,,2,1\n"
	if err := os.WriteFile(file, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	checkFileImport(t, reader, "import-csv", file, "TickTick: 1 lists, 4 tasks", `Before leaving\nTickTick repeat: FREQ=HOURLY;INTERVAL=2`,
		`"Passport","",null,null,"2024-04-22T12:00"`, `"monthly",2,null,null,-1,5,5,"2028-12-10"`)
}

func TestCLIFileImportChild(t *testing.T) {
	if os.Getenv("LISTS_FILE_IMPORT_TEST_CHILD") != "1" {
		return
	}
	if err := run(context.Background(), os.Stdout, os.Args[3:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}

func checkFileImport(t *testing.T, reader, command, file, report string, samples ...string) (candidateDir, rustDir string) {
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
			CASE WHEN substr(t.done,1,10)=date('now') THEN 'completed at import' ELSE t.done END,t.wont,t.eff_parent,t.project,
			CASE WHEN l.id='inbox' THEN l.id ELSE l.name END,t.priority,
			(SELECT group_concat(tag,',' ORDER BY tag) FROM task_tags WHERE task_id=t.id),t.remind,
			json_extract(t.repeat,'$.freq'),json_extract(t.repeat,'$.interval'),json_extract(t.repeat,'$.weekdays'),
			json_extract(t.repeat,'$.monthday'),json_extract(t.repeat,'$.nth'),json_extract(t.repeat,'$.nth_weekday'),
			json_extract(t.repeat,'$.count'),json_extract(t.repeat,'$.until')) ORDER BY t.eff_parent,t.pos,t.id)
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
		// Both engines must read the same timezone at process startup.
		goCLI := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestCLIFileImportChild$", "--", candidate, command, file)
		goCLI.Env = append(goCLI.Environ(), "TZ=UTC", "LISTS_FILE_IMPORT_TEST_CHILD=1")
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
	return candidate, legacy
}
