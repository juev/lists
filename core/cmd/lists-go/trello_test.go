package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCLITrelloImportMatchesRustAndCanBeReimported(t *testing.T) {
	if os.Getenv("LISTS_TRELLO_TEST_CHILD") == "1" {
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
	ctx := t.Context()
	fixture := filepath.Join(t.TempDir(), "board.json")
	if err := os.WriteFile(fixture, []byte(`{"name":"Launch","lists":[{"id":"l1","name":"To do"},{"id":"l2","name":"Old","closed":true}],
	"labels":[{"id":"lb1","name":"Needs Review","color":"red"},{"id":"lb2","color":"green"}],
	"cards":[{"id":"c1","name":"Ship it","desc":"All of it","idList":"l1","idLabels":["lb1","lb2"],"due":"2026-10-09T09:00:00.000+02:00","start":"2026-10-08T23:00:00.000-02:00"},
	{"id":"c2","name":"Archived","closed":true,"idList":"l1"},{"id":"c3","name":"Old list","idList":"l2"}],
	"checklists":[{"idCard":"c1","checkItems":[{"id":"i2","name":"Second","state":"incomplete","pos":2},{"id":"i1","name":"First","state":"complete","pos":1}]}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	legacy, candidate := t.TempDir(), filepath.Join(t.TempDir(), "fresh")
	rust := exec.CommandContext(ctx, reader, legacy, "import", fixture)
	rust.Env = append(rust.Environ(), "TZ=UTC")
	expected, err := rust.CombinedOutput()
	if err != nil || !bytes.Contains(expected, []byte("Trello: 1 lists, 3 tasks, 0 attachments")) || !bytes.Contains(expected, []byte("2 archived cards")) {
		t.Fatalf("Rust fixture: %v %s", err, expected)
	}
	var out bytes.Buffer
	if err := run(ctx, &out, []string{candidate, "init"}); err != nil {
		t.Fatal(err)
	}
	snapshot := func(dir string) [][9]string {
		t.Helper()
		db, err := openDatabase(dir, "ro")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		rows, err := db.Query(`SELECT t.id,t.title,l.name,coalesce(t.eff_parent,''),t.notes,coalesce(t.start,''),coalesce(t.due,''),cast(t.done IS NOT NULL as text),coalesce((SELECT group_concat(tag, ',' ORDER BY tag) FROM task_tags WHERE task_id=t.id),'') FROM tasks t JOIN lists l ON l.id=t.eff_list ORDER BY t.eff_parent IS NOT NULL,t.pos,t.id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var rowsOut [][9]string
		for rows.Next() {
			var r [9]string
			if err := rows.Scan(&r[0], &r[1], &r[2], &r[3], &r[4], &r[5], &r[6], &r[7], &r[8]); err != nil {
				t.Fatal(err)
			}
			rowsOut = append(rowsOut, r)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return rowsOut
	}
	want := snapshot(legacy)
	if len(want) != 3 || strings.Join(want[0][1:], "|") != "Ship it|Launch: To do||All of it|2026-10-09|2026-10-09T07:00|0|green,needs-review" || want[1][1] != "First" || want[1][3] != want[0][0] || want[1][7] != "1" || want[2][1] != "Second" || want[2][7] != "0" {
		t.Fatalf("Rust fixture missed expected fields: %v", want)
	}
	for range 2 {
		// TZ must be set before the child Go runtime initializes time.Local.
		goCLI := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestCLITrelloImportMatchesRustAndCanBeReimported$", "--", candidate, "import-json", fixture)
		goCLI.Env = append(goCLI.Environ(), "TZ=UTC", "LISTS_TRELLO_TEST_CHILD=1")
		if got, err := goCLI.CombinedOutput(); err != nil || !bytes.Equal(got, expected) {
			t.Fatalf("Go import: %v %q; Rust: %q", err, got, expected)
		}
		if got := snapshot(candidate); !reflect.DeepEqual(got, want) {
			t.Fatalf("Go: %v; Rust: %v", got, want)
		}
	}
	if err := os.WriteFile(fixture, []byte(`{"lists":[{"id":"l1","name":"Changed"}],"cards":[{"id":"c1","idList":"l1","name":"Changed"},{"idList":"l1","name":"No ID"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := run(ctx, &out, []string{candidate, "import-json", fixture}); err == nil || !strings.Contains(err.Error(), "card has no ID") {
		t.Fatalf("malformed Trello import: %v %q", err, &out)
	}
	if got := snapshot(candidate); !reflect.DeepEqual(got, want) {
		t.Fatalf("malformed import changed the store: %v", got)
	}
}
