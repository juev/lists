package store

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/juev/lists/core/internal/caldav"
)

func TestCalDAVMissingCollectionDistinguishesMoveFromRemoval(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	const moving = "018564a8-f9b0-75a2-a9e3-32e82a3120fb"
	const removed = "018564a8-f9b0-75a2-a9e3-32e82a3120fc"
	oldMove := "/old/" + moving + "/"
	newMove := "/new/" + moving + "/"
	gone := "/old/" + removed + "/"
	for _, c := range []caldav.Calendar{{Href: oldMove, Name: "Moving"}, {Href: gone, Name: "Removed"}, {Href: newMove, Name: "Moving"}} {
		if _, err := mergeCalDAVCalendar(ctx, db, c, now); err != nil {
			t.Fatal(err)
		}
	}
	if err := SetListField(ctx, db, moving, "sort", "priority", now); err != nil {
		t.Fatal(err)
	}
	if err := reconcileCalDAVMissingCollections(ctx, db, map[string]string{moving: newMove}, map[string]bool{oldMove: true, gone: true}, now); err != nil {
		t.Fatal(err)
	}
	var deleted bool
	var sort string
	if err := db.QueryRow(`SELECT deleted,sort FROM lists WHERE id=?`, moving).Scan(&deleted, &sort); err != nil || deleted || sort != "priority" {
		t.Fatalf("moving a collection removed its list or settings: %v/%q (%v)", deleted, sort, err)
	}
	if err := db.QueryRow(`SELECT deleted FROM lists WHERE id=?`, removed).Scan(&deleted); err != nil || !deleted {
		t.Fatalf("disappeared collection preserved its list: %v (%v)", deleted, err)
	}
	var href string
	for _, old := range []string{oldMove, gone} {
		if err := db.QueryRow(`SELECT href FROM caldav_calendars WHERE href=?`, old).Scan(&href); !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("old href remains cached: %q (%v)", href, err)
		}
	}
	if err := db.QueryRow(`SELECT href FROM caldav_calendars WHERE list_id=?`, moving).Scan(&href); err != nil || href != newMove {
		t.Fatalf("reconciled href: %q (%v)", href, err)
	}
}
