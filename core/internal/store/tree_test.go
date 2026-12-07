package store

import (
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"
)

func TestEffectiveTreeMatchesRust(t *testing.T) {
	reader, demo := os.Getenv("LISTS_RUST_READER"), os.Getenv("LISTS_RUST_DEMO")
	if reader == "" || demo == "" {
		t.Skip("set LISTS_RUST_READER and LISTS_RUST_DEMO to the compiled Rust examples")
	}
	run := func(binary string, args ...string) {
		t.Helper()
		if out, err := exec.Command(binary, args...).CombinedOutput(); err != nil {
			t.Fatalf("%s: %v\n%s", filepath.Base(binary), err, out)
		}
	}
	type task struct {
		id, parent, list string
		deleted          bool
	}
	read := func(rust bool) []task {
		t.Helper()
		dir := t.TempDir()
		run(demo, dir)
		db, err := sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if _, err := db.Exec(`INSERT INTO lists (id,deleted) VALUES ('probe-live',0),('probe-gone',1)`); err != nil {
			t.Fatal(err)
		}
		if _, err := db.Exec(`INSERT INTO tasks (id,parent_id,parent_stamp,list_id,deleted,purged) VALUES
			('probe-a','probe-b','01','probe-live',0,0),
			('probe-b','probe-a','01','probe-live',1,0),
			('probe-c','probe-a','02','inbox',0,0),
			('probe-d','missing','03','probe-gone',0,0),
			('probe-e','probe-e','04','probe-live',0,1),
			('probe-f','probe-g','06','probe-live',0,0),
			('probe-g','probe-f','05','inbox',0,0)`); err != nil {
			t.Fatal(err)
		}
		if rust {
			var id string
			if err := db.QueryRow(`SELECT id FROM tasks WHERE title='Квартальный отчёт'`).Scan(&id); err != nil {
				t.Fatal(err)
			}
			run(reader, dir, "note", id, "Rebuild effective tree")
		} else {
			tx, err := db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if err := rebuildTree(t.Context(), tx); err != nil {
				t.Fatal(err)
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
		}
		rows, err := db.Query(`SELECT id,coalesce(eff_parent,''),eff_list,eff_deleted FROM tasks WHERE id LIKE 'probe-%' ORDER BY id`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		got := []task{}
		for rows.Next() {
			var row task
			if err := rows.Scan(&row.id, &row.parent, &row.list, &row.deleted); err != nil {
				t.Fatal(err)
			}
			got = append(got, row)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return got
	}
	want := []task{
		{"probe-a", "probe-b", "probe-live", true}, {"probe-b", "", "probe-live", true},
		{"probe-c", "probe-a", "probe-live", true}, {"probe-d", "", "inbox", false},
		{"probe-e", "", "probe-live", true}, {"probe-f", "", "probe-live", false},
		{"probe-g", "probe-f", "probe-live", false},
	}
	if rust := read(true); !slices.Equal(rust, want) {
		t.Fatalf("Rust fixture did not exercise expected tree: %#v", rust)
	}
	if goTree := read(false); !slices.Equal(goTree, want) {
		t.Fatalf("Go tree differs from Rust: %#v", goTree)
	}
}
