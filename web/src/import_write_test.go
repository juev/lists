package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/web/internal/store"
)

var importTestNow = time.UnixMilli(1).UTC()

func importOracle(t *testing.T) string {
	t.Helper()
	cli := os.Getenv("LISTS_RUST_READER")
	if cli == "" {
		t.Skip("set LISTS_RUST_READER to the baseline lists example")
	}
	return cli
}

func importRust(t *testing.T, cli, dir string, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, cli, append([]string{dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("Rust %v: %v: %s", args, err, out)
	}
	return string(out)
}

func importOpen(t *testing.T, dir string) *sql.DB {
	t.Helper()
	db, err := openExistingStore(t.Context(), dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func importDB(t *testing.T, cli string) (*sql.DB, string, string) {
	t.Helper()
	rustDir, goDir := t.TempDir(), t.TempDir()
	importRust(t, cli, rustDir, "list")
	// The CLI is closed; copy its empty schema. Rust never opens the Go destination.
	data, err := os.ReadFile(filepath.Join(rustDir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(goDir, "lists.sqlite"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	return importOpen(t, goDir), goDir, rustDir
}

func importSQL(t *testing.T, db *sql.DB, stmt string, args ...any) {
	t.Helper()
	if _, err := db.ExecContext(t.Context(), stmt, args...); err != nil {
		t.Fatal(err)
	}
}

func importExport(t *testing.T, db *sql.DB, dir string) store.Export {
	t.Helper()
	got, err := store.BuildExportJSON(t.Context(), db, dir, "", importTestNow)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func importJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func importFile(t *testing.T, data []byte) string {
	t.Helper()
	name := filepath.Join(t.TempDir(), "Lists.json")
	if err := os.WriteFile(name, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return name
}

func importCheckReport(t *testing.T, report listsImportReport, rust string) {
	t.Helper()
	want := fmt.Sprintf("%s: %d lists, %d tasks, %d attachments\n", report.Source, report.Lists, report.Tasks, report.Attachments)
	for _, note := range report.Notes {
		want += "- " + note + "\n"
	}
	if want != rust {
		t.Fatalf("Go report %q; Rust %q", want, rust)
	}
}

func TestImportListsJSONGoExportMatchesRust(t *testing.T) {
	cli := importOracle(t)
	source, sourceDir, _ := importDB(t, cli)
	importSQL(t, source, `UPDATE lists SET show_done=1,default_priority=3 WHERE id='inbox';
		INSERT INTO lists(id,name,color,icon,sort,show_done,default_priority,default_due,archived,pos) VALUES
		('b',' Home ','#11aa22','star.fill','start',1,2,1,0,'A'),('a','Archive','','','priority',0,1,0,1,'B');
		INSERT INTO tasks(id,list_id,parent_id,title,notes,start,due,remind,priority,repeat,done,wont,project,pos) VALUES
		('root','b',NULL,' Project ',' markdown ',NULL,'2026-10-10',NULL,1,NULL,NULL,0,1,'A'),
		('work','b','root','Work',' full task ','2026-10-05','2026-10-06T10:30','2026-10-06T10:00',3,
		 '{"freq":"weekly","interval":2,"weekdays":[4,1],"count":5,"from_done":true}',NULL,0,0,'A'),
		('child','b','work','First','strip me','2026-10-01','2026-10-02','2026-10-01T10:00',2,
		 '{"freq":"daily","interval":3}', '2026-10-03T12:00',1,0,'A'),
		('deep','b','child','Lift after First','strip me too',NULL,NULL,NULL,0,NULL,NULL,0,0,'B'),
		('last','b','work','Last','',NULL,NULL,NULL,0,NULL,NULL,0,0,'C'),
		('archived','a',NULL,'In archive','',NULL,NULL,NULL,0,NULL,NULL,0,0,'A'),
		('in','inbox',NULL,'Inbox item','',NULL,NULL,NULL,0,NULL,NULL,0,0,'B');
		INSERT INTO task_tags VALUES('work',' #Δelta TAG '),('child','discard');
		INSERT INTO filters(id,name,spec,pos) VALUES
		('f2',' Mixed ','{"due":{"kind":"next","days":3},"list_ids":["b","missing","inbox","a"],"tags":[" Keep "],"min_priority":"low","status":"wont","text":"needle"}','A'),
		('f1','Anything','{}','B');
		INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES
		('file','work','one.txt','text/plain',4,'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'),
		('file2','child','two.txt','text/plain',4,'0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef')`)
	importSQL(t, source, `INSERT INTO task_tags(task_id,tag) VALUES('work',?),('work',?)`, strings.Repeat("x", 196), strings.Repeat("y", 197))
	exported := importExport(t, source, sourceDir)
	if len(exported.Tasks) != 7 || len(exported.Lists) != 3 || len(exported.Filters) != 2 {
		t.Fatalf("incomplete Go export: %+v", exported)
	}
	data := importJSON(t, exported)
	for _, tc := range []struct{ setting, destination string }{{"", "inbox"}, {"wanted", "wanted"}, {"last", "fallback"}} {
		t.Run(tc.destination, func(t *testing.T) {
			db, dir, rustDir := importDB(t, cli)
			seed := func(db *sql.DB) {
				importSQL(t, db, `INSERT INTO lists(id,name,pos,archived) VALUES('archive','Old archived','A',1),('fallback','Fallback','B',0),('wanted','Chosen','C',0)`)
				if tc.setting != "" {
					importSQL(t, db, `INSERT INTO fields(kind,id,field,value,stamp) VALUES
					('settings','app','inbox_hidden','true','000000000001-0000-000000000000'),
					('settings','app','new_task_list',?,'000000000001-0001-000000000000')`, jsonString(tc.setting))
				}
			}
			seed(db)
			seed(importOpen(t, rustDir))
			report, err := importListsJSON(t.Context(), db, data, importTestNow)
			if err != nil {
				t.Fatal(err)
			}
			got := importExport(t, db, dir)
			inbox := slices.IndexFunc(got.Tasks, func(row store.ExportTask) bool { return row.Title == "Inbox item" })
			if inbox < 0 || got.Tasks[inbox].List != tc.destination {
				t.Fatalf("R121 destination %q missing: %+v", tc.destination, got.Tasks)
			}
			if report.Lists != 2 || report.Tasks != 7 || report.Attachments != 0 || len(report.Notes) != 3 {
				t.Fatalf("incomplete import: %+v", report)
			}
			if blobs, err := os.ReadDir(filepath.Join(dir, "blobs")); !os.IsNotExist(err) && (err != nil || len(blobs) != 0) {
				t.Fatalf("unexpected blob state: %v %v", blobs, err)
			}
			goState := importState(t, db, false)
			importCheckReport(t, report, importRust(t, cli, rustDir, "import", importFile(t, data)))
			rustDB := importOpen(t, rustDir)
			want := importExport(t, rustDB, rustDir)
			if string(importJSON(t, got)) != string(importJSON(t, want)) {
				t.Fatalf("Go export: %s\nRust import: %s", importJSON(t, got), importJSON(t, want))
			}
			if wantState := importState(t, rustDB, false); !reflect.DeepEqual(goState, wantState) {
				for q, rows := range goState {
					if !reflect.DeepEqual(rows, wantState[q]) {
						t.Errorf("%s\nGo: %v\nRust: %v", q, rows, wantState[q])
					}
				}
			}
		})
	}
}

func TestImportListsJSONMatchesRustForNestedCycle(t *testing.T) {
	cli := importOracle(t)
	for _, hold := range []bool{false, true} {
		t.Run(fmt.Sprintf("sync_hold=%t", hold), func(t *testing.T) {
			db, dir, rustDir := importDB(t, cli)
			const data = `{"format":"lists","version":1,"lists":[{"id":"l","name":"Imported"}],
				"tasks":[{"id":"a","parent":"b","title":"A","notes":"drops"},
				{"id":"b","parent":"c","title":"B"},{"id":"c","parent":"a","title":"C","notes":"kept","repeat":{"FREQ":"weekly","interval":2}},
				{"id":"d","parent":"a","title":"D","notes":"deep"}]}`
			rust := importOpen(t, rustDir)
			for _, dest := range []*sql.DB{db, rust} {
				// No active lists: R121 resolves before the new list is created.
				importSQL(t, dest, `INSERT INTO fields(kind,id,field,value,stamp) VALUES
					('settings','app','inbox_hidden','true','000000000001-0000-000000000000')`)
				if hold {
					importSQL(t, dest, `INSERT INTO meta(key,value) VALUES('tidy_hold','1')`)
				}
			}
			report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow)
			if err != nil {
				t.Fatal(err)
			}
			got := importState(t, db, false)
			exported := importExport(t, db, dir)
			for _, task := range exported.Tasks {
				if task.List != "inbox" {
					t.Fatalf("R121 selected new list: %+v", task)
				}
			}
			importCheckReport(t, report, importRust(t, cli, rustDir, "import", importFile(t, []byte(data))))
			if want := importState(t, rust, false); !reflect.DeepEqual(got, want) {
				t.Fatalf("Go: %v\nRust: %v", got, want)
			}
			if len(exported.Tasks) != 4 || len(exported.Lists) != 2 {
				t.Fatalf("wrong cycle fixture result: %+v", exported)
			}
			idx := slices.IndexFunc(exported.Tasks, func(row store.ExportTask) bool { return row.Title == "D" })
			wantParent := importID("task", "c")
			if hold {
				wantParent = importID("task", "a")
			}
			if idx < 0 || exported.Tasks[idx].Parent == nil || *exported.Tasks[idx].Parent != wantParent {
				t.Fatalf("cycle was not normalized according to the sync hold: %+v", exported.Tasks)
			}
		})
	}
}

func TestImportListsJSONRepeatUpdatesWithoutDuplicates(t *testing.T) {
	cli := importOracle(t)
	db, dir, rustDir := importDB(t, cli)
	const initial = `{"format":"lists","version":1,"lists":[{"id":"list","name":"First","color":"#11bb22","icon":"star"}],
		"tasks":[{"id":"task","list":"list","title":"Old title","notes":"old note","tags":["old"],"done":"2026-10-01T10:00","wontDo":true},
		{"id":"kept","title":"Omitted later"}],"filters":[{"id":"f","name":"Old filter","spec":{"list_ids":["list"]}}]}`
	const changed = `{"format":"lists","version":1,"lists":[{"id":"list","name":"Changed"}],
		"tasks":[{"id":"new","list":"not-in-file","title":"New task","parent":"also-missing"},
		{"id":"task","list":"list","title":"Changed title","tags":["new"],"parent":"task","wontDo":true}],
		"filters":[{"id":"f","name":"Changed filter","spec":{"status":"done"}}]}`
	var first map[string][]string
	var firstGoStamp, firstRustStamp string
	id := importID("task", "task")
	for step, data := range []string{initial, initial, changed} {
		report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow)
		if err != nil {
			t.Fatal(err)
		}
		got := importState(t, db, false)
		_, goStamp, goDirty := titleRegister(t, db, id)
		importCheckReport(t, report, importRust(t, cli, rustDir, "import", importFile(t, []byte(data))))
		rust := importOpen(t, rustDir)
		_, rustStamp, rustDirty := titleRegister(t, rust, id)
		if want := importState(t, rust, false); !reflect.DeepEqual(got, want) {
			t.Fatalf("step %d diverged from Rust\nGo: %v\nRust: %v", step, got, want)
		}
		if report.Lists != 1 || report.Tasks != 2 || report.Attachments != 0 {
			t.Fatalf("step %d reported %+v", step, report)
		}
		switch step {
		case 0:
			first, firstGoStamp, firstRustStamp = got, goStamp, rustStamp
			// Pretend the registers were sent to sync before replay of the input.
			importSQL(t, db, `UPDATE fields SET dirty=0`)
			importSQL(t, rust, `UPDATE fields SET dirty=0`)
		case 1:
			if !reflect.DeepEqual(first, got) || goStamp <= firstGoStamp || rustStamp <= firstRustStamp || !goDirty || !rustDirty {
				t.Fatal("replay must be a semantic no-op but restamp the writes")
			}
		}
		if err := rust.Close(); err != nil {
			t.Fatal(err)
		}
	}
	export := importExport(t, db, dir)
	if len(export.Tasks) != 3 || len(export.Lists) != 2 || len(export.Filters) != 1 {
		t.Fatalf("wrong number of records after changed input: %+v", export)
	}
	idx := slices.IndexFunc(export.Tasks, func(row store.ExportTask) bool { return row.ID == id })
	if idx < 0 {
		t.Fatal("reimport did not preserve the task ID")
	}
	row := export.Tasks[idx]
	if row.Title != "Changed title" || !slices.Equal(row.Tags, []string{"new", "old"}) || row.Wont || row.Done != nil || row.Notes != "" || row.Parent != nil {
		t.Fatalf("unexpected update: %+v", row)
	}
}

func TestImportListsJSONPreservesOriginalRecords(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	ctx := t.Context()
	list, err := createList(ctx, db, "Original list", importTestNow)
	if err != nil {
		t.Fatal(err)
	}
	listID := textID(t, list)
	project, _, err := createProject(ctx, db, "Original project", "list:"+listID, importTestNow)
	if err != nil {
		t.Fatal(err)
	}
	child, _, err := createSubtask(ctx, db, project.ID, "Original child", importTestNow)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := createFilter(ctx, db, "Original filter", []byte(`{"list_ids":["`+listID+`"]}`), importTestNow); err != nil {
		t.Fatal(err)
	}
	digest := exportBlob(t, dir, "synthetic file")
	importSQL(t, db, `INSERT INTO attachments(id,task_id,name,mime,size,sha256) VALUES('original',?,'a.txt','text/plain',14,?)`, child.ID, digest)
	before := importState(t, db, true)
	exported := importExport(t, db, dir)
	if len(exported.Tasks) != 2 || len(exported.Lists) != 2 || len(exported.Filters) != 1 || len(exported.Tasks[1].Attachments) != 1 {
		t.Fatalf("incomplete original fixture: %+v", exported)
	}
	report, err := importListsJSON(ctx, db, importJSON(t, exported), importTestNow)
	if err != nil {
		t.Fatal(err)
	}
	after := importState(t, db, true)
	for query, rows := range before {
		for _, row := range rows {
			if !slices.Contains(after[query], row) {
				t.Errorf("%s: lost or changed pre-existing row %s", query, row)
			}
		}
	}
	files, err := os.ReadDir(filepath.Join(dir, "blobs"))
	if err != nil || len(files) != 1 || files[0].Name() != digest {
		t.Fatalf("unexpected blob state: %v %v", files, err)
	}
	got := importExport(t, db, dir)
	if report.Tasks != 2 || report.Lists != 1 || report.Attachments != 0 || len(report.Notes) != 2 || len(got.Tasks) != 4 || len(got.Lists) != 3 || len(got.Filters) != 2 {
		t.Fatalf("wrong result importing into the source store: %+v; %+v", report, got)
	}
}

func TestImportListsJSONNormalizesExistingDescendantsOfChangedProject(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	ctx := t.Context()
	project := importID("task", "p")
	data := func(mark string) []byte {
		return []byte(`{"format":"lists","version":1,"tasks":[{"id":"p","title":"Project","project":` + mark + `}]}`)
	}
	if _, err := importListsJSON(ctx, db, data("true"), importTestNow); err != nil {
		t.Fatal(err)
	}
	child, _, err := createSubtask(ctx, db, project, "Related existing task", importTestNow)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := editTaskText(ctx, db, child.ID, "notes", "strip related note", importTestNow); err != nil {
		t.Fatal(err)
	}
	// A separate pre-R10 row belongs to the same list but not the imported tree.
	importSQL(t, db, `INSERT INTO tasks(id,title) VALUES('other','Unrelated parent');
		INSERT INTO tasks(id,parent_id,eff_parent,title,notes) VALUES('other-child','other','other','Unrelated child','keep unrelated note')`)
	if _, err := importListsJSON(ctx, db, data("false"), importTestNow); err != nil {
		t.Fatal(err)
	}
	exported := importExport(t, db, dir)
	for id, want := range map[string]string{child.ID: "", "other-child": "keep unrelated note"} {
		idx := slices.IndexFunc(exported.Tasks, func(row store.ExportTask) bool { return row.ID == id })
		if idx < 0 || exported.Tasks[idx].Notes != want {
			t.Fatalf("expected %q to keep note %q: %+v", id, want, exported.Tasks)
		}
	}
}

// Incoming children can resolve a blank row's stable ID to an existing task.
func TestImportListsJSONNormalizesBlankTitleAncestry(t *testing.T) {
	cli := importOracle(t)
	const data = `{"format":"lists","version":1,"tasks":[{"id":"anchor","title":"  "},
		{"id":"leaf","parent":"anchor","title":"Incoming","notes":"incoming note","done":"2026-10-01"}]}`
	const legacy = `{"format":"lists","version":1,"tasks":[{"id":"root","title":"Root"},
		{"id":"middle","parent":"root","title":"Middle","notes":"middle note"},
		{"id":"anchor","parent":"middle","title":"Existing anchor","notes":"anchor note"}]}`
	root, middle := importID("task", "root"), importID("task", "middle")
	anchor, leaf := importID("task", "anchor"), importID("task", "leaf")
	for _, hold := range []bool{false, true} {
		t.Run(fmt.Sprintf("sync_hold=%t", hold), func(t *testing.T) {
			db, dir, rustDir := importDB(t, cli)
			rust := importOpen(t, rustDir)
			for _, dest := range []*sql.DB{db, rust} {
				importSQL(t, dest, `INSERT INTO meta(key,value) VALUES('tidy_hold','1')`)
			}
			if _, err := importListsJSON(t.Context(), db, []byte(legacy), importTestNow); err != nil {
				t.Fatal(err)
			}
			importRust(t, cli, rustDir, "import", importFile(t, []byte(legacy)))
			if !hold {
				for _, dest := range []*sql.DB{db, rust} {
					importSQL(t, dest, `DELETE FROM meta WHERE key='tidy_hold'`)
				}
			}
			// The side branch shares an ancestor, but is not on the incoming path.
			// Rust tidies the whole store, so seed the scoped-write control in Go only.
			importSQL(t, db, `INSERT INTO tasks(id,parent_id,eff_parent,title,notes,pos) VALUES
				('side',?,?,'Side','keep side note','z'),('side-child','side','side','Side child','keep side child note','A')`, root, root)
			importSQL(t, db, `CREATE TRIGGER keep_side BEFORE UPDATE ON tasks WHEN OLD.id IN ('side','side-child') BEGIN
					SELECT RAISE(ABORT,'unrelated task write'); END`)
			if !hold {
				before := importState(t, db, true)
				importSQL(t, db, `CREATE TRIGGER refuse_linked_tidy BEFORE UPDATE OF notes ON tasks
					WHEN OLD.title='Existing anchor' AND OLD.notes='anchor note' AND NEW.notes='' BEGIN
						SELECT RAISE(ABORT,'linked ancestor tidy fault'); END`)
				if report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err == nil || !strings.Contains(err.Error(), "linked ancestor tidy fault") || report.Source != "" {
					t.Errorf("expected linked ancestor tidy fault, got report=%+v, error=%v", report, err)
				} else if got := importState(t, importOpen(t, dir), true); !reflect.DeepEqual(before, got) {
					t.Fatal("linked normalization fault left committed state")
				}
				importSQL(t, db, `DROP TRIGGER refuse_linked_tidy`)
			}
			report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow)
			if err != nil || report.Tasks != 1 {
				t.Fatalf("blank row should be skipped: report=%+v, error=%v", report, err)
			}
			check := func(dest *sql.DB) {
				t.Helper()
				for _, want := range []struct{ id, parent, title, notes, done string }{
					{middle, root, "Middle", "middle note", ""},
					{anchor, middle, "Existing anchor", "anchor note", ""},
					{leaf, anchor, "Incoming", "incoming note", "2026-10-01"},
				} {
					if !hold {
						want.parent, want.notes = root, ""
					}
					var parent, effectiveParent, title, notes, done string
					err := dest.QueryRow(`SELECT parent_id,eff_parent,title,notes,coalesce(done,'') FROM tasks WHERE id=?`, want.id).
						Scan(&parent, &effectiveParent, &title, &notes, &done)
					if err != nil || parent != want.parent || effectiveParent != want.parent || title != want.title || notes != want.notes || done != want.done {
						t.Errorf("%s: parent=%q effective=%q title=%q notes=%q done=%q err=%v; want %+v", want.id, parent, effectiveParent, title, notes, done, err, want)
					}
				}
			}
			check(db)
			importCheckReport(t, report, importRust(t, cli, rustDir, "import", importFile(t, []byte(data))))
			check(rust)
		})
	}
}

func TestImportListsJSONLiftsImmediatelyAfterFormerParentAtTies(t *testing.T) {
	db, _, _ := importDB(t, importOracle(t))
	root, a, b := importID("task", "root"), importID("task", "a"), importID("task", "b")
	importSQL(t, db, `INSERT INTO tasks(id,title,pos) VALUES(?,'Root','K')`, root)
	importSQL(t, db, `INSERT INTO tasks(id,parent_id,eff_parent,title,pos) VALUES
		('early',?1,?1,'Early','A'),(?2,?1,?1,'A','K'),('c',?1,?1,'C','K'),
		(?3,?1,?1,'B','K'),('dd',?1,?1,'D','K'),('tail-a',?1,?1,'Tail A','Y'),('tail-b',?1,?1,'Tail B','Y')`, root, a, b)
	const data = `{"format":"lists","version":1,"tasks":[{"id":"root","title":""},{"id":"a","title":""},{"id":"b","title":""},
		{"id":"l1","parent":"a","title":"One"},{"id":"l2","parent":"a","title":"Two"},
		{"id":"l3","parent":"b","title":"Three"},{"id":"deep","parent":"l1","title":"Deep"}]}`
	// I9 is the oracle here. Rust's between(equal, equal) sorts after both bounds.
	if report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err != nil || report.Tasks != 4 {
		t.Fatalf("wrong lifting result: report=%+v, error=%v", report, err)
	}
	read := func(query string, args ...any) []string {
		t.Helper()
		rows, err := db.QueryContext(t.Context(), query, args...)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var got []string
		for rows.Next() {
			var value string
			if err := rows.Scan(&value); err != nil {
				t.Fatal(err)
			}
			got = append(got, value)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got, want := read(`SELECT title FROM tasks WHERE eff_parent=? ORDER BY pos,id`, root),
		[]string{"Early", "A", "One", "Deep", "Two", "C", "B", "Three", "D", "Tail A", "Tail B"}; !slices.Equal(got, want) {
		t.Errorf("I9 order: got %v, want %v", got, want)
	}
	if got, want := read(`SELECT id FROM fields WHERE kind='task' AND field='pos'
		AND id IN (?1,?2,'c','dd','early','tail-a','tail-b') ORDER BY id`, a, b), []string{a, "dd"}; !slices.Equal(got, want) {
		t.Errorf("only the two necessary existing position writes: got %v, want %v", got, want)
	}
}

func TestImportListsJSONKeepsEarliestBlockWhenNoKeyPrecedesTie(t *testing.T) {
	db, _, _ := importDB(t, importOracle(t))
	root, anchor := importID("task", "root"), importID("task", "a")
	importSQL(t, db, `INSERT INTO tasks(id,title,pos) VALUES(?,'Root','V')`, root)
	importSQL(t, db, `INSERT INTO tasks(id,parent_id,eff_parent,title,pos) VALUES
		(?2,?1,?1,'Anchor',''),('b',?1,?1,'B',''),('c',?1,?1,'C',''),('d',?1,?1,'D',''),('tail',?1,?1,'Tail','z')`, root, anchor)
	const data = `{"format":"lists","version":1,"tasks":[{"id":"a","title":""},{"id":"l1","parent":"a","title":"Lifted"}]}`
	if _, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err != nil {
		t.Fatal(err)
	}
	var titles string
	if err := db.QueryRowContext(t.Context(), `SELECT group_concat(title,'|') FROM
		(SELECT title FROM tasks WHERE eff_parent=? ORDER BY pos,id)`, root).Scan(&titles); err != nil || titles != "Anchor|Lifted|B|C|D|Tail" {
		t.Errorf("I9 order with empty positions: got %q; error=%v", titles, err)
	}
	var changed string
	if err := db.QueryRowContext(t.Context(), `SELECT coalesce(group_concat(id,','),'') FROM
		(SELECT id FROM fields WHERE kind='task' AND field='pos' AND id IN (?,'b','c','d','tail') ORDER BY id)`, anchor).Scan(&changed); err != nil || changed != "b,c,d" {
		t.Errorf("only the blocking suffix can need new keys: got %q; error=%v", changed, err)
	}
}

func TestImportListsJSONRollsBackOnSubtaskNormalizationFault(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	ctx := t.Context()
	if _, err := createList(ctx, db, "Keep me", importTestNow); err != nil {
		t.Fatal(err)
	}
	const data = `{"format":"lists","version":1,"lists":[{"id":"l","name":"New list"}],
		"tasks":[{"id":"p","list":"l","title":"Parent","tags":["keep"]},{"id":"c","list":"l","parent":"p","title":"Subtask","notes":"strip me"}],
		"filters":[{"id":"f","name":"New filter","spec":{"list_ids":["l"]}}]}`
	importSQL(t, db, `CREATE TRIGGER refuse_import_tidy BEFORE UPDATE OF notes ON tasks
		WHEN OLD.title='Subtask' AND OLD.notes='strip me' AND NEW.notes='' BEGIN
			SELECT CASE WHEN EXISTS(SELECT 1 FROM lists WHERE name='New list')
				AND EXISTS(SELECT 1 FROM filters WHERE name='New filter')
				AND EXISTS(SELECT 1 FROM tasks p WHERE p.id=OLD.eff_parent AND p.title='Parent')
				AND EXISTS(SELECT 1 FROM task_tags WHERE tag='keep')
				AND EXISTS(SELECT 1 FROM fields WHERE kind='task' AND id=OLD.id AND field='notes' AND value='null')
			THEN RAISE(ABORT,'fault after normalization register and projections')
			ELSE RAISE(ABORT,'fault point reached too early') END;
		END`)
	before := importState(t, db, true)
	if report, err := importListsJSON(ctx, db, []byte(data), importTestNow); err == nil || !strings.Contains(err.Error(), "fault after normalization register and projections") || report.Source != "" {
		t.Fatalf("report=%+v, error=%v; expected the post-write SQL fault", report, err)
	}
	if got := importState(t, importOpen(t, dir), true); !reflect.DeepEqual(got, before) {
		t.Fatalf("rollback left changes: before %v, after %v", before, got)
	}
	importSQL(t, db, `DROP TRIGGER refuse_import_tidy`)
	if _, err := importListsJSON(ctx, db, []byte(data), importTestNow); err != nil {
		t.Fatal(err)
	}
	if got := importExport(t, db, dir); len(got.Tasks) != 2 || got.Tasks[1].Notes != "" || got.Tasks[1].Parent == nil {
		t.Fatalf("same input without fault must commit a normalized subtask: %+v", got)
	}
}

func TestImportListsJSONRefusesV2AndUnknownWithoutWriting(t *testing.T) {
	db, dir, _ := importDB(t, importOracle(t))
	before := importState(t, db, true)
	files := exportDirDigest(t, dir)
	for _, tc := range []struct{ name, data, reason string }{
		{"v2", `{"format":"lists","version":2,"tasks":[{"id":"item","title":"Must not write"}]}`, "update the app"},
		{"noninteger", `{"format":"lists","version":1.0}`, "update the app"},
		{"unknown object", `{"format":"other","version":1,"tasks":[{"id":"item","title":"Must not write"}]}`, "unknown import format"},
		{"unknown array", `[{"format":"lists","version":1}]`, "unknown import format"},
		{"trailing junk", `{"format":"lists","version":1,"tasks":[{"id":"item","title":"Must not write"}]} {}`, "not valid Lists JSON"},
		{"unpaired surrogate", `{"format":"lists","version":1,"tasks":[{"id":"\ud800","title":"Must not write"}]}`, "not valid Lists JSON"},
		{"bad UTF-8", "{\"format\":\"lists\",\"version\":1,\"exported\":\"\xff\"}", "not UTF-8"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// A nil DB is intentional: reaching the writer on rejection is a test failure.
			if _, err := importListsJSON(t.Context(), nil, []byte(tc.data), importTestNow); err == nil || !strings.Contains(err.Error(), tc.reason) {
				t.Fatalf("boundary error = %v, want %q", err, tc.reason)
			}
			if _, err := importListsJSON(t.Context(), db, []byte(tc.data), importTestNow); err == nil || !strings.Contains(err.Error(), tc.reason) {
				t.Fatalf("error = %v, want %q", err, tc.reason)
			}
			if !reflect.DeepEqual(before, importState(t, db, true)) || !reflect.DeepEqual(files, exportDirDigest(t, dir)) {
				t.Fatal("rejected input changed the store")
			}
		})
	}
}

func TestImportListsJSONChecksNumberRangeBeforeWriting(t *testing.T) {
	cli := importOracle(t)
	const head = `{"format":"lists","version":1,"tasks":[{"id":"t","title":"Synthetic task"}],`
	for _, tc := range []struct {
		name, members string
		reject        bool
	}{
		{"ignored", `"unknown":{"nest":[-1e400]}`, true},
		{"overwritten", `"unknown":{"same":1e400,"same":null}`, true},
		{"long_integer", `"unknown":` + strings.Repeat("9", 309), true},
		{"pinned_rounding_overflow", `"unknown":[1.7976931348623158e308]`, true},
		{"finite", `"unknown":[18446744073709551615,-9223372036854775808,18446744073709551616,-9223372036854775809,
			1.7976931348623157e308,-1.7976931348623157e308,0e999999999999,1e-999999999999,"1e400",{"bool":true}]`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, dir, rustDir := importDB(t, cli)
			before, files := importState(t, db, true), exportDirDigest(t, dir)
			data := []byte(head + tc.members + `}`)
			if !json.Valid(data) {
				t.Fatal("invalid test JSON syntax")
			}
			if tc.reject {
				ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
				defer cancel()
				out, err := exec.CommandContext(ctx, cli, rustDir, "import", importFile(t, data)).CombinedOutput()
				if e, ok := err.(*exec.ExitError); !ok || e.ExitCode() != 1 || !strings.Contains(string(out), "number out of range") {
					t.Fatalf("Rust range check: error=%v, output=%s", err, out)
				}
			}
			report, err := importListsJSON(t.Context(), db, data, importTestNow)
			if !tc.reject {
				if err != nil || report.Tasks != 1 {
					t.Fatalf("finite numbers and unknown fields must be accepted: report=%+v, error=%v", report, err)
				}
				importCheckReport(t, report, importRust(t, cli, rustDir, "import", importFile(t, data)))
				return
			}
			if err == nil || !strings.Contains(err.Error(), "number out of range") || report.Source != "" {
				t.Errorf("Go range check: report=%+v, error=%v", report, err)
			} else if _, err := importListsJSON(t.Context(), nil, data, importTestNow); err == nil || !strings.Contains(err.Error(), "number out of range") {
				t.Errorf("expected a range error before opening a transaction, got %v", err)
			}
			if !reflect.DeepEqual(before, importState(t, db, true)) || !reflect.DeepEqual(files, exportDirDigest(t, dir)) {
				t.Error("out-of-range input changed the store")
			}
		})
	}
}

// Semantic register values and derived rows, without the wall-clock-dependent stamps.
func importState(t *testing.T, db *sql.DB, exact bool) map[string][]string {
	t.Helper()
	queries := []string{
		`SELECT json_array(kind,id,field,json(value)) FROM fields ORDER BY kind,id,field`,
		`SELECT json_array(id,name,color,icon,sort,show_done,default_priority,default_due,pos,archived,deleted) FROM lists ORDER BY id`,
		`SELECT json_array(id,list_id,parent_id,title,notes,start,due,priority,json(repeat),remind,pos,done,wont,deleted,purged,log_of,project,eff_parent,eff_list,eff_deleted) FROM tasks ORDER BY id`,
		`SELECT json_array(task_id,tag) FROM task_tags ORDER BY task_id,tag`,
		`SELECT json_array(id,task_id,name,mime,size,sha256,deleted) FROM attachments ORDER BY id`,
		`SELECT json_array(id,name,json(spec),pos,deleted) FROM filters ORDER BY id`,
	}
	if exact {
		queries = append(queries,
			`SELECT json_array(kind,id,field,value,stamp,dirty) FROM fields ORDER BY kind,id,field`,
			`SELECT json_array(id,done_stamp,parent_stamp) FROM tasks ORDER BY id`,
			`SELECT json_array(key,value) FROM meta ORDER BY key`)
	}
	out := make(map[string][]string)
	for _, query := range queries {
		func() {
			rows, err := db.QueryContext(t.Context(), query)
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			for rows.Next() {
				var row string
				if err := rows.Scan(&row); err != nil {
					t.Fatal(err)
				}
				// Canonicalize nested JSON objects (key ordering on disk is not a contract).
				var values []any
				if err := json.Unmarshal([]byte(row), &values); err != nil {
					t.Fatal(err)
				}
				out[query] = append(out[query], string(importJSON(t, values)))
			}
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
		}()
	}
	return out
}
