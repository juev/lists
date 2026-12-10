package main

import (
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestImportListsJSONNormalizesMovedBlankAncestryDescendants(t *testing.T) {
	const legacy = `{"format":"lists","version":1,"tasks":[
		{"id":"root","title":"Root"},
		{"id":"middle","parent":"root","title":"Middle"},
		{"id":"anchor","parent":"middle","title":"Anchor"},
		{"id":"existing","parent":"anchor","title":"Existing","notes":"existing note","done":"2026-10-01"},
		{"id":"deep","parent":"existing","title":"Deep","notes":"deep note"},
		{"id":"project","parent":"anchor","title":"Project","project":true},
		{"id":"full","parent":"project","title":"Full","notes":"full note"},
		{"id":"clear","parent":"full","title":"Clear without lifting","notes":"clear note"},
		{"id":"side","parent":"middle","title":"Side","notes":"unrelated note"},
		{"id":"side-child","parent":"side","title":"Side child","notes":"unrelated child note"}]}`
	const data = `{"format":"lists","version":1,"tasks":[{"id":"anchor","title":"  "},
		{"id":"incoming","parent":"anchor","title":"Incoming","notes":"incoming note"}]}`
	taskID := func(key string) string { return importID("task", key) }
	for _, mode := range []string{"normalize", "sync_hold", "rollback"} {
		t.Run(mode, func(t *testing.T) {
			db, dir, _ := importDB(t, importOracle(t))
			importSQL(t, db, `INSERT INTO meta(key,value) VALUES('tidy_hold','1')`)
			if _, err := importListsJSON(t.Context(), db, []byte(legacy), importTestNow); err != nil {
				t.Fatal(err)
			}
			// Import suppresses the project mark on nested rows. A legacy merge
			// can leave it set, which gives us a descendant that needs only clear.
			importSQL(t, db, `UPDATE fields SET value='true' WHERE kind='task' AND id=? AND field='project'`, taskID("project"))
			importSQL(t, db, `UPDATE tasks SET project=1 WHERE id=?`, taskID("project"))
			if mode != "sync_hold" {
				importSQL(t, db, `DELETE FROM meta WHERE key='tidy_hold'`)
			}
			// The side branch shares stationary Middle, not moved Anchor. An
			// UPSERT also fires BEFORE INSERT when updating an existing register.
			importSQL(t, db, `CREATE TRIGGER keep_side_register BEFORE INSERT ON fields
				WHEN NEW.kind='task' AND NEW.id IN (SELECT id FROM tasks WHERE title IN ('Side','Side child')) BEGIN
					SELECT RAISE(ABORT,'unrelated task register write'); END;
				CREATE TRIGGER keep_side_projection BEFORE UPDATE ON tasks
				WHEN OLD.title IN ('Side','Side child') BEGIN
					SELECT RAISE(ABORT,'unrelated task projection write'); END`)
			if mode == "rollback" {
				before := importState(t, db, true)
				importSQL(t, db, `CREATE TRIGGER refuse_descendant_clear BEFORE UPDATE OF notes ON tasks
					WHEN OLD.title='Deep' AND OLD.notes='deep note' AND NEW.notes='' BEGIN
						SELECT CASE WHEN OLD.eff_parent=(SELECT id FROM tasks WHERE title='Root')
						AND EXISTS(SELECT 1 FROM tasks i WHERE i.title='Incoming' AND i.eff_parent=OLD.eff_parent)
						AND EXISTS(SELECT 1 FROM tasks e WHERE e.title='Existing' AND e.eff_parent=OLD.eff_parent)
						AND EXISTS(SELECT 1 FROM fields WHERE kind='task' AND id=OLD.id AND field='notes' AND value='null')
						THEN RAISE(ABORT,'descendant clear after lifts')
						ELSE RAISE(ABORT,'descendant clear before lifts') END;
					END`)
				report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow)
				if err == nil || !strings.Contains(err.Error(), "descendant clear after lifts") || report.Source != "" {
					t.Fatalf("expected fault after descendant lifts and clear register: report=%+v; error=%v", report, err)
				}
				if got := importState(t, importOpen(t, dir), true); !reflect.DeepEqual(got, before) {
					t.Fatal("descendant normalization fault left committed changes")
				}
				return
			}
			if report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err != nil || report.Tasks != 1 {
				t.Fatalf("expected only Incoming to be imported: report=%+v; error=%v", report, err)
			}
			for _, row := range []struct{ key, title, parent, notes, afterParent, afterNotes, done string }{
				{"anchor", "Anchor", "middle", "", "root", "", ""},
				{"existing", "Existing", "anchor", "existing note", "root", "", "2026-10-01"},
				{"incoming", "Incoming", "anchor", "incoming note", "root", "", ""},
				{"deep", "Deep", "existing", "deep note", "root", "", ""},
				{"project", "Project", "anchor", "", "root", "", ""},
				{"full", "Full", "project", "full note", "project", "full note", ""},
				{"clear", "Clear without lifting", "full", "clear note", "full", "", ""},
				{"side", "Side", "middle", "unrelated note", "middle", "unrelated note", ""},
				{"side-child", "Side child", "side", "unrelated child note", "side", "unrelated child note", ""},
			} {
				wantParent, wantNotes := row.parent, row.notes
				if mode == "normalize" {
					wantParent, wantNotes = row.afterParent, row.afterNotes
				}
				var parent, effective, title, notes, done string
				err := db.QueryRowContext(t.Context(), `SELECT parent_id,eff_parent,title,notes,coalesce(done,'') FROM tasks WHERE id=?`, taskID(row.key)).
					Scan(&parent, &effective, &title, &notes, &done)
				if err != nil || parent != taskID(wantParent) || effective != taskID(wantParent) || title != row.title || notes != wantNotes || done != row.done {
					t.Errorf("%s: parent=%q effective=%q title=%q notes=%q done=%q err=%v; want parent=%s (%s), title=%q notes=%q done=%q",
						row.key, parent, effective, title, notes, done, err, wantParent, taskID(wantParent), row.title, wantNotes, row.done)
				}
			}
		})
	}
}

func TestImportListsJSONNormalizesDescendantsOfPermanentCut(t *testing.T) {
	db, _, _ := importDB(t, importOracle(t))
	// Cut has the newest parent stamp and projects as the effective root.
	const legacy = `{"format":"lists","version":1,"tasks":[
		{"id":"link","parent":"cut","title":"Link"},
		{"id":"side","parent":"cut","title":"Side","notes":"clear after cut"},
		{"id":"child","parent":"side","title":"Side child","notes":"lift after cut"},
		{"id":"cut","parent":"link","title":"Cut","notes":"keep root note"}]}`
	const data = `{"format":"lists","version":1,"tasks":[{"id":"link","title":""},
		{"id":"incoming","parent":"link","title":"Incoming"}]}`
	cut, link := importID("task", "cut"), importID("task", "link")
	importSQL(t, db, `INSERT INTO meta(key,value) VALUES('tidy_hold','1')`)
	if _, err := importListsJSON(t.Context(), db, []byte(legacy), importTestNow); err != nil {
		t.Fatal(err)
	}
	var raw, effective string
	if err := db.QueryRowContext(t.Context(), `SELECT parent_id,coalesce(eff_parent,'') FROM tasks WHERE id=?`, cut).Scan(&raw, &effective); err != nil || raw != link || effective != "" {
		t.Fatalf("fixture needs an unrecorded cut: raw=%q effective=%q err=%v", raw, effective, err)
	}
	importSQL(t, db, `DELETE FROM meta WHERE key='tidy_hold'`)
	if report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err != nil || report.Tasks != 1 {
		t.Fatalf("import through effective cut: report=%+v; error=%v", report, err)
	}
	for _, row := range []struct{ key, parent, notes string }{
		{"cut", "", "keep root note"}, {"link", cut, ""}, {"incoming", cut, ""}, {"side", cut, ""}, {"child", cut, ""},
	} {
		var notes string
		err := db.QueryRowContext(t.Context(), `SELECT coalesce(parent_id,''),coalesce(eff_parent,''),notes FROM tasks WHERE id=?`, importID("task", row.key)).
			Scan(&raw, &effective, &notes)
		if err != nil || raw != row.parent || effective != row.parent || notes != row.notes {
			t.Errorf("%s: parent=%q effective=%q notes=%q err=%v; want parent=%q notes=%q", row.key, raw, effective, notes, err, row.parent, row.notes)
		}
	}
}

func TestImportListsJSONReusesPositionAtAdjacentKeys(t *testing.T) {
	root, b := importID("task", "root"), importID("task", "b")
	// x sorts after B; y and z sort before B, with z before y.
	for _, tc := range []struct {
		name, c string
		lifts   []string
		keys    []string // nil: at least one lift cannot fit without moving C
	}{
		{"fits_lower", "0c", []string{"x"}, []string{"K"}},
		{"fits_upper", "z", []string{"y"}, []string{"K0"}},
		{"mixed_bounds", "m", []string{"x", "y"}, []string{"K", "K0"}},
		{"id_conflict", "0c", []string{"y"}, nil},
		{"mixed_id_conflict", "m", []string{"y", "z"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, _, _ := importDB(t, importOracle(t))
			importSQL(t, db, `INSERT INTO tasks(id,title,pos) VALUES(?,'Root','V')`, root)
			importSQL(t, db, `INSERT INTO tasks(id,parent_id,eff_parent,title,pos) VALUES
				('0a',?1,?1,'A','K'),(?2,?1,?1,'B','K'),(?3,?1,?1,'C','K0'),('tail',?1,?1,'Tail','Y')`, root, b, tc.c)
			importSQL(t, db, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
				SELECT 'task',t.id,'pos',json_quote(t.pos),'000000000000-0000-'||m.value,0
				FROM tasks t JOIN meta m ON m.key='device' WHERE t.eff_parent=?`, root)
			type position struct {
				pos, raw, stamp string
				dirty           bool
			}
			readPosition := func(id string) position {
				t.Helper()
				var p position
				err := db.QueryRowContext(t.Context(), `SELECT t.pos,f.value,f.stamp,f.dirty FROM tasks t
					JOIN fields f ON f.kind='task' AND f.id=t.id AND f.field='pos' WHERE t.id=?`, id).
					Scan(&p.pos, &p.raw, &p.stamp, &p.dirty)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			before := map[string]position{}
			for _, id := range []string{"0a", b, tc.c, "tail"} {
				before[id] = readPosition(id)
			}
			data := `{"format":"lists","version":1,"tasks":[{"id":"b","title":""}`
			want := []string{"A", "B"}
			for _, key := range tc.lifts {
				data += `,{"id":"` + key + `","parent":"b","title":"` + strings.ToUpper(key) + `"}`
				want = append(want, strings.ToUpper(key))
			}
			data += `]}`
			if report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err != nil || report.Tasks != len(tc.lifts) {
				t.Fatalf("lift import: report=%+v; error=%v", report, err)
			}
			var titles string
			want = append(want, "C", "Tail")
			if err := db.QueryRowContext(t.Context(), `SELECT group_concat(title,'|') FROM
				(SELECT title FROM tasks WHERE eff_parent=? ORDER BY pos,id)`, root).Scan(&titles); err != nil || !slices.Equal(strings.Split(titles, "|"), want) {
				t.Errorf("I9 order: got %q want %v; error=%v", titles, want, err)
			}
			for id, old := range before {
				got := readPosition(id)
				if id == tc.c && tc.keys == nil {
					if got.pos == old.pos || got.stamp <= old.stamp || !got.dirty || got.raw != string(importJSON(t, got.pos)) {
						t.Errorf("blocking C position needs a newer register: got %+v; before %+v", got, old)
					}
				} else if got != old {
					t.Errorf("existing position register %q rewritten: got %+v; before %+v", id, got, old)
				}
			}
			for i, key := range tc.keys {
				if got := readPosition(importID("task", tc.lifts[i])).pos; got != key {
					t.Errorf("lift %s used position %q, want reusable key %q", tc.lifts[i], got, key)
				}
			}
		})
	}
}

func TestImportListsJSONKeepsLargerTieBlockAtAdjacentKeys(t *testing.T) {
	root, a, x := importID("task", "root"), importID("task", "a"), importID("task", "x")
	const b, c, tail = "b", "c", "tail"
	for _, tc := range []struct {
		name, lower, preceding string
		canShare               bool
	}{
		{"fits_predecessor", "0", "", true},
		{"predecessor_id_conflict", "e", "", false},
		{"fits_after_preceding_lift", importID("task", "l1"), "y", true},
		{"preceding_lift_id_conflict", importID("task", "l1"), "lead-1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			last := tc.lower
			if tc.preceding != "" {
				last = importID("task", tc.preceding)
				if last <= tc.lower {
					t.Fatal("fixture needs a preceding lift that can share L's key")
				}
			}
			if !(a < b && b < c && c < x) || (last < a) != tc.canShare {
				t.Fatal("fixture does not have the required ID order")
			}
			db, _, _ := importDB(t, importOracle(t))
			importSQL(t, db, `INSERT INTO tasks(id,title,pos) VALUES(?,'Root','V')`, root)
			importSQL(t, db, `INSERT INTO tasks(id,parent_id,eff_parent,title,pos) VALUES
				(?2,?1,?1,'L','K'),(?3,?1,?1,'A','K0'),(?4,?1,?1,'B','K0'),
				(?5,?1,?1,'C','K0'),(?6,?1,?1,'Tail','Y')`, root, tc.lower, a, b, c, tail)
			importSQL(t, db, `INSERT INTO fields(kind,id,field,value,stamp,dirty)
				SELECT 'task',t.id,'pos',json_quote(t.pos),'000000000000-0000-'||m.value,t.title='Tail'
				FROM tasks t JOIN meta m ON m.key='device' WHERE t.eff_parent=?`, root)
			type position struct {
				pos, raw, stamp string
				dirty           bool
			}
			readPosition := func(id string) position {
				t.Helper()
				var p position
				err := db.QueryRowContext(t.Context(), `SELECT t.pos,f.value,f.stamp,f.dirty FROM tasks t
					JOIN fields f ON f.kind='task' AND f.id=t.id AND f.field='pos' WHERE t.id=?`, id).
					Scan(&p.pos, &p.raw, &p.stamp, &p.dirty)
				if err != nil {
					t.Fatal(err)
				}
				return p
			}
			ids := []string{tc.lower, a, b, c, tail}
			before := make(map[string]position, len(ids))
			for _, id := range ids {
				before[id] = readPosition(id)
			}
			data := `{"format":"lists","version":1,"tasks":[{"id":"a","title":""},
				{"id":"x","parent":"a","title":"X"}`
			wantOrder, wantTasks := "L|A|X|B|C|Tail", 1
			if tc.preceding != "" {
				data += `,{"id":"l1","title":""},{"id":"` + tc.preceding + `","parent":"l1","title":"Earlier lift"}`
				wantOrder, wantTasks = "L|Earlier lift|A|X|B|C|Tail", 2
			}
			data += `]}`
			if report, err := importListsJSON(t.Context(), db, []byte(data), importTestNow); err != nil || report.Tasks != wantTasks {
				t.Fatalf("lift import: report=%+v; error=%v", report, err)
			}
			var titles string
			if err := db.QueryRowContext(t.Context(), `SELECT group_concat(title,'|') FROM
				(SELECT title FROM tasks WHERE eff_parent=? ORDER BY pos,id)`, root).Scan(&titles); err != nil || titles != wantOrder {
				t.Errorf("I9 order: got %q, want %q; error=%v", titles, wantOrder, err)
			}
			for _, id := range ids {
				got, old := readPosition(id), before[id]
				switch {
				case tc.canShare && id == a:
					if got.pos != "K" || got.raw != `"K"` || got.stamp <= old.stamp || !got.dirty {
						t.Errorf("A needs a newer dirty position at K: got %+v; before %+v", got, old)
					}
				case !tc.canShare && (id == b || id == c):
					if got.pos <= old.pos || got.raw != string(importJSON(t, got.pos)) || got.stamp <= old.stamp || !got.dirty {
						t.Errorf("blocking position %q needs a newer dirty register: got %+v; before %+v", id, got, old)
					}
				default:
					if got != old {
						t.Errorf("retained position %q changed: got %+v; before %+v", id, got, old)
					}
				}
			}
			if got := readPosition(x); tc.canShare && (got.pos != "K" || got.raw != `"K"` || !got.dirty) {
				t.Errorf("X needs the shared K position: got %+v", got)
			}
			if tc.preceding != "" {
				if got := readPosition(last); got.pos != "K" || got.raw != `"K"` || !got.dirty {
					t.Errorf("earlier lift needs the shared K position: got %+v", got)
				}
			}
		})
	}
}
