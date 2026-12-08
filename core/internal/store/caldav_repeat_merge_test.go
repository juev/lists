package store

import (
	"database/sql"
	"slices"
	"testing"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func TestCalDAVCancelledOccurrenceAdvances(t *testing.T) {
	db, _, _ := undoFixture(t)
	ctx := t.Context()
	now := time.Date(2099, 1, 30, 18, 0, 0, 0, time.UTC)
	id, err := CreateTask(ctx, db, "inbox", "Repeating", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := SetTaskDate(ctx, db, id, "due", "2099-01-30", now); err != nil {
		t.Fatal(err)
	}
	if err := SetTaskRepeat(ctx, db, id, `{"freq":"daily","interval":1,"count":3}`, now); err != nil {
		t.Fatal(err)
	}
	calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + id + "\n" +
		"SUMMARY:Repeating\nDUE:20990130\nRRULE:FREQ=DAILY;COUNT=3\nSTATUS:CANCELLED\nEND:VTODO\nEND:VCALENDAR\n")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		return mergeCalDAVTaskFields(ctx, tx, "inbox", caldav.ReadTask(calendar, time.UTC), now)
	}); err != nil {
		t.Fatal(err)
	}
	got, err := ReadTask(ctx, db, id)
	if err != nil || got.Done != nil || got.DueText() != "2099-01-31" || got.Repeat == nil ||
		got.Repeat.Count == nil || *got.Repeat.Count != 2 {
		t.Fatalf("cancelled occurrence did not advance: %+v (%v)", got, err)
	}
	log, err := ReadTask(ctx, db, occurrenceID(id, "2099-01-30"))
	if err != nil || !log.Log || !log.Wont || log.Done == nil || *log.Done != "2099-01-30T18:00" {
		t.Fatalf("cancelled occurrence log: %+v (%v)", log, err)
	}
}

func TestCalDAVForeignOutcomeChangeKeepsCloseMoment(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	id, err := CreateTask(ctx, db, "inbox", "Task", now)
	if err != nil {
		t.Fatal(err)
	}
	merge := func(properties string) OpenTask {
		t.Helper()
		calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + id + "\nSUMMARY:Task\n" + properties + "END:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
			return mergeCalDAVTaskFields(ctx, tx, "inbox", caldav.ReadTask(calendar, time.UTC), now)
		}); err != nil {
			t.Fatal(err)
		}
		got, err := ReadTask(ctx, db, id)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	for _, test := range []struct {
		properties string
		wont       bool
	}{
		{"STATUS:CANCELLED\nCOMPLETED:20990130T180000Z\n", true},
		{"STATUS:COMPLETED\nCOMPLETED:20990130T180000Z\n", true},
		{"STATUS:COMPLETED\nCOMPLETED:20990130T183000Z\n", false},
	} {
		got := merge(test.properties)
		if got.Done == nil || *got.Done != "2099-01-30T18:00" || got.Wont != test.wont {
			t.Fatalf("outcome or original close moment lost for %q: %+v", test.properties, got)
		}
	}
	if got := merge("STATUS:NEEDS-ACTION\n"); got.Done != nil || got.Wont {
		t.Fatalf("foreign reopen did not clear the close: %+v", got)
	}
}

func TestCalDAVForeignRepeatPreservesFromDone(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	id, err := CreateTask(ctx, db, "inbox", "Task", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := SetTaskRepeat(ctx, db, id, `{"freq":"weekly","interval":1,"weekdays":[5,1,5],"from_done":true}`, now); err != nil {
		t.Fatal(err)
	}
	merge := func(rule string) {
		t.Helper()
		calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + id + "\nSUMMARY:Task\n" + rule + "END:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
			return mergeCalDAVTaskFields(ctx, tx, "inbox", caldav.ReadTask(calendar, time.UTC), now)
		}); err != nil {
			t.Fatal(err)
		}
	}
	stamp := func() string {
		t.Helper()
		var stamp string
		if err := db.QueryRowContext(ctx, `SELECT stamp FROM fields WHERE kind='task' AND id=? AND field='repeat'`, id).Scan(&stamp); err != nil {
			t.Fatal(err)
		}
		return stamp
	}
	before := stamp()
	merge("RRULE:FREQ=WEEKLY;BYDAY=MO,FR\n")
	merge("RRULE:FREQ=YEARLY;BYMONTH=7\n")
	if stamp() != before {
		t.Fatal("equivalent or unsupported RRULE rewrote the repeat register")
	}
	merge("RRULE:FREQ=MONTHLY;BYDAY=-1SA;COUNT=3\n")
	got, err := ReadTask(ctx, db, id)
	if err != nil || got.Repeat == nil || got.Repeat.Freq != "monthly" || !got.Repeat.FromDone || got.Repeat.Nth == nil ||
		*got.Repeat.Nth != -1 || got.Repeat.NthWeekday == nil || *got.Repeat.NthWeekday != 6 || got.Repeat.Count == nil || *got.Repeat.Count != 3 ||
		!slices.Equal(got.Repeat.Weekdays, nil) || stamp() <= before {
		t.Fatalf("did not apply the foreign RRULE while preserving from_done: %+v (%v)", got.Repeat, err)
	}
	merge("")
	got, err = ReadTask(ctx, db, id)
	if err != nil || got.Repeat != nil {
		t.Fatalf("missing RRULE should clear a known rule: %+v (%v)", got.Repeat, err)
	}
}
