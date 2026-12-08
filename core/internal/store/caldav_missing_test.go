package store

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/juev/lists/core/internal/caldav"
)

func TestCalDAVMissingObjectTrashesOnlyConfirmedMissingTask(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	const first = "/fixture/lists-inbox/"
	const second = "/fixture/work/"
	object := func(id string) string {
		return "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + id + "\nSUMMARY:Original\nEND:VTODO\nEND:VCALENDAR\n"
	}
	for _, item := range []struct{ calendar, slug, id string }{
		{first, "moves.ics", "moves"}, {second, "arrived.ics", "moves"},
		{first, "missing.ics", "missing"}, {"/fixture/unchecked/", "unlisted.ics", "unlisted"},
	} {
		if _, err := mergeCalDAVObject(ctx, db, nil, "inbox", item.calendar, item.calendar+item.slug, `"before"`, object(item.id), now); err != nil {
			t.Fatal(err)
		}
	}
	if err := RenameTask(ctx, db, "missing", "Local edit before remote deletion", now); err != nil {
		t.Fatal(err)
	}
	// Only calendars with complete inventories can prove that an href disappeared.
	checked := map[string][]caldav.ObjectRef{first: {}, second: {{Href: second + "arrived.ics"}}}
	if _, err := db.Exec(`CREATE TRIGGER reject_caldav_forget BEFORE DELETE ON caldav_items BEGIN SELECT RAISE(ABORT,'fixture cache failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := reconcileCalDAVMissingObjects(ctx, db, checked, now); err == nil {
		t.Fatal("cache failure did not abort the removal")
	}
	var premature bool
	if err := db.QueryRow(`SELECT deleted FROM tasks WHERE id='missing'`).Scan(&premature); err != nil || premature {
		t.Fatalf("cache failure left task deleted: %v (%v)", premature, err)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_caldav_forget`); err != nil {
		t.Fatal(err)
	}
	if err := reconcileCalDAVMissingObjects(ctx, db, checked, now); err != nil {
		t.Fatal(err)
	}
	for _, want := range []struct {
		id      string
		deleted bool
	}{{"moves", false}, {"missing", true}, {"unlisted", false}} {
		var deleted bool
		if err := db.QueryRow(`SELECT deleted FROM tasks WHERE id=?`, want.id).Scan(&deleted); err != nil || deleted != want.deleted {
			t.Fatalf("%s: deleted=%v (%v), want %v", want.id, deleted, err, want.deleted)
		}
	}
	var title string
	if err := db.QueryRow(`SELECT title FROM tasks WHERE id='missing'`).Scan(&title); err != nil || title != "Local edit before remote deletion" {
		t.Fatalf("remote disappearance lost local edit: %q (%v)", title, err)
	}
	var href string
	if err := db.QueryRow(`SELECT href FROM caldav_items WHERE uid='missing'`).Scan(&href); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("vanished href still cached: %q (%v)", href, err)
	}
	if _, err := db.Exec(`INSERT INTO caldav_items(href,calendar,uid,etag,raw) VALUES ('/fixture/unchecked/task.ics','/fixture/unchecked/','unlisted','\"hold\"','')`); err != nil {
		t.Fatal(err)
	}
	if err := reconcileCalDAVMissingObjects(ctx, db, map[string][]caldav.ObjectRef{}, now); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT href FROM caldav_items WHERE href='/fixture/unchecked/task.ics'`).Scan(&href); err != nil {
		t.Fatalf("discarded an unchecked calendar's item: %v", err)
	}
}
