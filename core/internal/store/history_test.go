package store

import (
	"context"
	"database/sql"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func undoFixture(t *testing.T) (*sql.DB, *History, time.Time) {
	t.Helper()
	now := time.Now()
	dir := filepath.Join(t.TempDir(), "data")
	if err := Initialize(t.Context(), dir, now); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", filepath.Join(dir, "lists.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db, NewHistory(db), now
}

func TestUndoRestoresTaskPlacementAndDateInOrder(t *testing.T) {
	db, history, now := undoFixture(t)
	ctx := t.Context()
	other, _, err := CreateList(ctx, db, "Other", now)
	if err != nil {
		t.Fatal(err)
	}
	id, err := CreateTask(ctx, db, "inbox", "Task", now)
	if err != nil {
		t.Fatal(err)
	}
	position := func() string {
		t.Helper()
		var pos string
		if err := db.QueryRowContext(ctx, `SELECT pos FROM tasks WHERE id=?`, id).Scan(&pos); err != nil {
			t.Fatal(err)
		}
		return pos
	}
	oldPosition := position()
	setDue := func(ctx context.Context, day string) {
		t.Helper()
		if err := SetTaskDate(ctx, db, id, "due", day, now); err != nil {
			t.Fatal(err)
		}
	}
	setDue(ctx, "2099-01-31")
	actor := history.ForActor(ctx, "owner")
	setDue(actor, "2099-01-30")
	if err := MoveTask(actor, db, id, other, "", "", now); err != nil {
		t.Fatal(err)
	}
	undo := func(actor string, want int) {
		t.Helper()
		if got, err := history.Undo(ctx, actor, now); err != nil || got != want {
			t.Fatalf("undo %q: got %d, want %d (%v)", actor, got, want, err)
		}
	}
	check := func(wantList, wantDate string) {
		t.Helper()
		var list, due string
		if err := db.QueryRowContext(ctx, `SELECT eff_list,due FROM tasks WHERE id=?`, id).Scan(&list, &due); err != nil || list != wantList || due != wantDate {
			t.Fatalf("got %s due %s, want %s due %s (%v)", list, due, wantList, wantDate, err)
		}
	}
	undo("someone else", 0)
	check(other, "2099-01-30")
	undo("owner", 1)
	check("inbox", "2099-01-30")
	if pos := position(); pos != oldPosition {
		t.Fatalf("position %s was not restored to %s", pos, oldPosition)
	}
	undo("owner", 1)
	check("inbox", "2099-01-31")
	undo("owner", 0)
	if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
		var file string
		if err := db.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&file); err != nil {
			t.Fatal(err)
		}
		out, err := exec.CommandContext(ctx, reader, filepath.Dir(file), "list").CombinedOutput()
		if err != nil || string(out) != "inbox	2099-01-31	Task\n" {
			t.Fatalf("Rust did not read the undone state: %s (%v)", out, err)
		}
	}
}

func TestUndoCoalescesConsecutiveTitleEdits(t *testing.T) {
	db, history, now := undoFixture(t)
	ctx := t.Context()
	id, err := CreateTask(ctx, db, "inbox", "Original", now)
	if err != nil {
		t.Fatal(err)
	}
	actor := history.ForActor(ctx, "editor")
	for _, title := range []string{"First", "Second"} {
		if err := RenameTask(actor, db, id, title, now); err != nil {
			t.Fatal(err)
		}
		if can, revision := history.Status("editor"); !can || revision != 1 {
			t.Fatalf("undo state after %q: %v, revision %d; want true, 1", title, can, revision)
		}
	}
	if got, err := history.Undo(ctx, "editor", now); err != nil || got != 1 {
		t.Fatalf("undo: got %d, want one step (%v)", got, err)
	}
	var title string
	if err := db.QueryRowContext(ctx, `SELECT title FROM tasks WHERE id=?`, id).Scan(&title); err != nil || title != "Original" {
		t.Fatalf("title after undo = %q, want Original (%v)", title, err)
	}
	if got, err := history.Undo(ctx, "editor", now); err != nil || got != 0 {
		t.Fatalf("two title edits created separate steps: %d (%v)", got, err)
	}
	if can, revision := history.Status("editor"); can || revision != 1 {
		t.Fatalf("undo state after coalesced undo: %v, revision %d; want false, 1", can, revision)
	}
}

func TestUndoGroupLeavesChangedTaskAlone(t *testing.T) {
	db, history, now := undoFixture(t)
	ctx := t.Context()
	actor := history.ForActor(ctx, "editor")
	newTask := func(title string) string {
		t.Helper()
		id, err := CreateTask(ctx, db, "inbox", title, now)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	a, b := newTask("A"), newTask("B")
	history.BeginGroup("editor")
	for _, id := range []string{a, b} {
		if err := SetTaskDate(actor, db, id, "due", "2099-01-31", now); err != nil {
			t.Fatal(err)
		}
	}
	history.EndGroup("editor")
	if err := SetTaskDate(ctx, db, b, "due", "2099-02-01", now); err != nil {
		t.Fatal(err)
	}
	if got, err := history.Undo(ctx, "editor", now); err != nil || got != 1 {
		t.Fatalf("group undid %d tasks, want 1 (%v)", got, err)
	}
	for id, want := range map[string]string{a: "", b: "2099-02-01"} {
		var due string
		if err := db.QueryRowContext(ctx, `SELECT coalesce(due,'') FROM tasks WHERE id=?`, id).Scan(&due); err != nil || due != want {
			t.Fatalf("due %q, want %q (%v)", due, want, err)
		}
	}
	if got, err := history.Undo(ctx, "editor", now); err != nil || got != 0 {
		t.Fatalf("group left a separate step: %d (%v)", got, err)
	}
}

func TestUndoAttachmentKeepsBlobAndTrashesRegister(t *testing.T) {
	db, history, now := undoFixture(t)
	ctx := t.Context()
	var path string
	if err := db.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&path); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	file := filepath.Join(t.TempDir(), "sample.txt")
	if err := os.WriteFile(file, []byte("sample"), 0600); err != nil {
		t.Fatal(err)
	}
	id, err := CreateTask(ctx, db, "inbox", "Task", now)
	if err != nil {
		t.Fatal(err)
	}
	attach, err := AddAttachment(history.ForActor(ctx, "editor"), db, root, id, file, "", now)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := history.Undo(ctx, "editor", now); err != nil || got != 1 {
		t.Fatalf("attachment undo: got %d, want 1 (%v)", got, err)
	}
	var hash string
	var deleted bool
	if err := db.QueryRow(`SELECT sha256,deleted FROM attachments WHERE id=?`, attach).Scan(&hash, &deleted); err != nil || !deleted {
		t.Fatalf("attachment is not in trash (%v)", err)
	}
	if raw, err := root.ReadFile("blobs/" + hash); err != nil || string(raw) != "sample" {
		t.Fatalf("blob did not survive undo: %v", err)
	}
}

func TestUndoRepeatRestoresDatesAndKeepsOccurrenceIdentity(t *testing.T) {
	db, history, _ := undoFixture(t)
	ctx := t.Context()
	now := time.Date(2096, 2, 29, 12, 0, 0, 0, time.UTC)
	id, err := CreateTask(ctx, db, "inbox", "Repeat", now)
	if err != nil {
		t.Fatal(err)
	}
	for field, date := range map[string]string{"start": "2096-02-28", "due": "2096-02-29", "remind": "2096-02-29T10:00"} {
		if err := SetTaskDate(ctx, db, id, field, date, now); err != nil {
			t.Fatal(err)
		}
	}
	if err := SetTaskRepeat(ctx, db, id, `{"freq":"daily","interval":1,"count":3}`, now); err != nil {
		t.Fatal(err)
	}
	if _, err := CompleteTask(history.ForActor(ctx, "editor"), db, id, true, now); err != nil {
		t.Fatal(err)
	}
	var logID string
	if err := db.QueryRow(`SELECT id FROM tasks WHERE log_of=? AND done IS NOT NULL AND wont=1`, id).Scan(&logID); err != nil {
		t.Fatalf("occurrence was not written: %v", err)
	}
	if got, err := history.Undo(ctx, "editor", now); err != nil || got != 1 {
		t.Fatalf("repeat undo: got %d, want 1 (%v)", got, err)
	}
	var due, start, remind string
	var count uint32
	if err := db.QueryRow(`SELECT due,start,remind,json_extract(repeat,'$.count') FROM tasks WHERE id=?`, id).Scan(&due, &start, &remind, &count); err != nil || due != "2096-02-29" || start != "2096-02-28" || remind != "2096-02-29T10:00" || count != 3 {
		t.Fatalf("repeat state: %q %q %q %d (%v)", due, start, remind, count, err)
	}
	var kept string
	if err := db.QueryRow(`SELECT id FROM tasks WHERE log_of=? AND done IS NULL AND wont=0 AND deleted=0`, id).Scan(&kept); err != nil || logID != kept {
		t.Fatalf("occurrence identity not preserved: %q, want %q (%v)", kept, logID, err)
	}
}

func TestUndoGroupRollbackRetainsHistory(t *testing.T) {
	db, history, now := undoFixture(t)
	ctx := t.Context()
	actor := history.ForActor(ctx, "editor")
	a, err := CreateTask(ctx, db, "inbox", "A", now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := CreateTask(ctx, db, "inbox", "B", now)
	if err != nil {
		t.Fatal(err)
	}
	history.BeginGroup("editor")
	for _, id := range []string{a, b} {
		if err := SetTaskDate(actor, db, id, "due", "2099-01-31", now); err != nil {
			t.Fatal(err)
		}
	}
	history.EndGroup("editor")
	// Undo visits B first; fail A's reversal after B has been written.
	if _, err := db.Exec(`CREATE TRIGGER reject_undo BEFORE UPDATE ON fields WHEN NEW.field='due' AND NEW.value='null' AND EXISTS(SELECT 1 FROM tasks WHERE id=NEW.id AND title='A') BEGIN SELECT RAISE(ABORT,'blocked undo'); END`); err != nil {
		t.Fatal(err)
	}
	if got, err := history.Undo(ctx, "editor", now); got != 0 || err == nil || !strings.Contains(err.Error(), "blocked undo") {
		t.Fatalf("failed undo: count %d (%v)", got, err)
	}
	if can, rev := history.Status("editor"); !can || rev != 1 {
		t.Fatalf("failed undo discarded history: available %v, revision %d", can, rev)
	}
	var dueCount int
	if err := db.QueryRow(`SELECT count(*) FROM tasks WHERE due='2099-01-31'`).Scan(&dueCount); err != nil || dueCount != 2 {
		t.Fatalf("partial undo leaked: %d tasks still due (%v)", dueCount, err)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_undo`); err != nil {
		t.Fatal(err)
	}
	if got, err := history.Undo(ctx, "editor", now); got != 2 || err != nil {
		t.Fatalf("retry: count %d, want 2 (%v)", got, err)
	}
}
