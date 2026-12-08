package store

import (
	"database/sql"
	"testing"

	"github.com/juev/lists/core/internal/caldav"
)

func TestCalDAVCalendarMaterializesForeignList(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	const wantID = "bfa0e7e4-2da1-5ea6-8334-3f62f1cc44a3"
	remote := caldav.Calendar{Href: "/cal/fixture/foreign-list/", Name: "Foreign list", Color: "#d0aabbff"}
	apply := func() (string, error) { return mergeCalDAVCalendar(ctx, db, remote, now) }
	if _, err := db.Exec(`CREATE TRIGGER reject_calendar BEFORE INSERT ON caldav_calendars BEGIN SELECT RAISE(ABORT,'fixture cache failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := apply(); err == nil {
		t.Fatal("calendar cache error did not abort the merge")
	}
	var count int
	if err := db.QueryRow(`SELECT count(*) FROM fields WHERE kind='list' AND id=?`, wantID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("cache failure retained list registers: %d (%v)", count, err)
	}
	if _, err := db.Exec(`DROP TRIGGER reject_calendar`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		id, err := apply()
		if err != nil || id != wantID {
			t.Fatalf("foreign calendar identity: %q (%v)", id, err)
		}
	}
	var name, color, pos string
	if err := db.QueryRow(`SELECT name,color,pos FROM lists WHERE id=?`, wantID).Scan(&name, &color, &pos); err != nil || name != remote.Name || color != "#D0AABB" || pos == "" {
		t.Fatalf("foreign list: %q/%q/%q (%v)", name, color, pos, err)
	}
	var href string
	if err := db.QueryRow(`SELECT href FROM caldav_calendars WHERE list_id=?`, wantID).Scan(&href); err != nil || href != remote.Href {
		t.Fatalf("calendar cache: %q (%v)", href, err)
	}
	var duplicate string
	if err := db.QueryRow(`SELECT href FROM caldav_calendars WHERE list_id=? AND href!=?`, wantID, remote.Href).Scan(&duplicate); err != sql.ErrNoRows {
		t.Fatalf("unexpected second calendar: %q (%v)", duplicate, err)
	}
}
