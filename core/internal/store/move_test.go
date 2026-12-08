package store

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func TestMoveTaskDoesNotReviveSuppressedParent(t *testing.T) {
	ctx, now := t.Context(), time.Now()
	dir := filepath.Join(t.TempDir(), "data")
	if err := Initialize(ctx, dir, now); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	a, err := CreateTask(ctx, db, "inbox", "A", now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := CreateTask(ctx, db, "inbox", "B", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeTasks(ctx, db, now, func(*sql.Tx) ([]taskWrite, error) {
		return []taskWrite{{a, []taskField{{"parent", b}}}, {b, []taskField{{"parent", a}, {"project", true}}}}, nil
	}); err != nil {
		t.Fatal(err)
	}
	check := func(parent sql.NullString) {
		t.Helper()
		var raw, effective sql.NullString
		if err := db.QueryRow(`SELECT parent_id,eff_parent FROM tasks WHERE id=?`, b).Scan(&raw, &effective); err != nil || raw != parent || effective.Valid {
			t.Fatalf("B raw/effective parent = %v/%v, want %v/null (%v)", raw, effective, parent, err)
		}
	}
	check(sql.NullString{String: a, Valid: true})
	history := NewHistory(db)
	if err := MoveTask(history.ForActor(ctx, "editor"), db, a, "inbox", "", "", now); err != nil {
		t.Fatal(err)
	}
	check(sql.NullString{})
	if count, err := history.Undo(ctx, "editor", now); err != nil || count != 1 {
		t.Fatalf("undo: count %d, want 1 (%v)", count, err)
	}
	check(sql.NullString{})
	var parent sql.NullString
	if err := db.QueryRow(`SELECT eff_parent FROM tasks WHERE id=?`, a).Scan(&parent); err != nil || !parent.Valid || parent.String != b {
		t.Fatalf("undo did not restore the visible parent: %v (%v)", parent, err)
	}
}
