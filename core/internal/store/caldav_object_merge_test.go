package store

import (
	"testing"
	"time"
)

func TestCalDAVObjectCachesOnlyCommittedChanges(t *testing.T) {
	db, _, _ := undoFixture(t)
	ctx := t.Context()
	now := time.Date(2099, 1, 30, 18, 0, 0, 0, time.UTC)
	const href = "/fixture/lists-inbox/repeat.ics"
	const calendar = "/fixture/lists-inbox/"
	const body = "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:repeat\nSUMMARY:Daily\nDUE:20990130\nRRULE:FREQ=DAILY;COUNT=3\nSTATUS:CANCELLED\nEND:VTODO\nEND:VCALENDAR\n"
	const etag = `"fixture-v1"`
	apply := func() (bool, error) {
		return mergeCalDAVObject(ctx, db, nil, "inbox", calendar, href, etag, body, now)
	}
	if _, err := db.Exec(`CREATE TRIGGER reject_caldav_item BEFORE INSERT ON caldav_items BEGIN SELECT RAISE(ABORT,'fixture cache failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := apply(); err == nil {
		t.Fatal("cache error did not abort the object")
	}
	var rows int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM fields WHERE kind='task'`).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("cache failure retained task writes: %d (%v)", rows, err)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_caldav_item`); err != nil {
		t.Fatal(err)
	}
	if changed, err := apply(); err != nil || !changed {
		t.Fatalf("first committed pull: %v (%v)", changed, err)
	}
	if changed, err := apply(); err != nil || changed {
		t.Fatalf("same ETag was replayed: %v (%v)", changed, err)
	}
	for _, replacement := range []string{"", etag} {
		applied, err := mergeCalDAVObject(ctx, db, nil, "inbox", calendar, href, replacement, body, now)
		if err != nil || applied {
			t.Fatalf("unchanged content applied after ETag changed: %v (%v)", applied, err)
		}
	}
	const repacked = "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nDTSTAMP:20990130T190000Z\r\nSTATUS:CANCELLED\r\nRRULE:FREQ=DAILY;COUNT=3\r\nDUE:20990130\r\nSUMMARY:Daily\r\nUID:repeat\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
	const updated = `"fixture-v2"`
	if applied, err := mergeCalDAVObject(ctx, db, nil, "inbox", calendar, href, updated, repacked, now); err != nil || applied {
		t.Fatalf("reordered server response replayed the completion: %v (%v)", applied, err)
	}
	got, err := ReadTask(ctx, db, "repeat")
	if err != nil || got.Done != nil || got.DueText() != "2099-01-31" || got.Repeat == nil || got.Repeat.Count == nil || *got.Repeat.Count != 2 {
		t.Fatalf("stored task changed on replay: %+v (%v)", got, err)
	}
	var cachedETag, cachedBody, uid string
	if err := db.QueryRowContext(ctx, `SELECT etag,raw,uid FROM caldav_items WHERE href=? AND calendar=?`, href, calendar).
		Scan(&cachedETag, &cachedBody, &uid); err != nil || cachedETag != updated || cachedBody != repacked || uid != "repeat" {
		t.Fatalf("object cache did not match the committed source: %q/%q (%v)", cachedETag, uid, err)
	}
}
