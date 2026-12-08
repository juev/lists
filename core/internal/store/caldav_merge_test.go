package store

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/juev/lists/core/internal/caldav"
)

func TestMaterializeRustCalDAVFromRadicale(t *testing.T) {
	address := os.Getenv("LISTS_CALDAV_FIXTURE_URL")
	if address == "" {
		t.Skip("run caldav-oracle.py --go-pull")
	}
	base, err := url.Parse(address)
	if err != nil || base.Hostname() != "127.0.0.1" || base.Scheme != "http" {
		t.Fatal("expected the disposable loopback Radicale URL")
	}
	db, _, now := undoFixture(t)
	ctx := t.Context()
	user, pass := os.Getenv("LISTS_CALDAV_USER"), os.Getenv("LISTS_CALDAV_PASSWORD")
	_, calendars, err := caldav.Discover(ctx, address, user, pass)
	if err != nil {
		t.Fatal(err)
	}
	var inbox string
	for _, c := range calendars {
		if strings.HasSuffix(c.Href, "/lists-inbox/") {
			inbox = c.Href
		}
	}
	if inbox == "" {
		t.Fatal("Rust did not publish the Inbox calendar")
	}
	objects, err := caldav.ListObjects(ctx, address, user, pass, inbox)
	if err != nil || len(objects) != 1 {
		t.Fatalf("expected one Rust VTODO: %v (%v)", objects, err)
	}
	body, etag, err := caldav.GetObject(ctx, address, user, pass, objects[0].Href)
	if err != nil || etag == "" || etag != objects[0].ETag {
		t.Fatalf("Rust object GET did not match the listing ETag: %v", err)
	}
	calendar, err := caldav.ParseCalendar(body)
	if err != nil {
		t.Fatal(err)
	}
	remote := caldav.ReadTask(calendar, time.UTC)
	if remote == nil || remote.State == nil {
		t.Fatal("Rust object has no Lists state")
	}
	if applied, err := mergeCalDAVObject(ctx, db, "inbox", inbox, objects[0].Href, etag, body, now); err != nil || !applied {
		t.Fatalf("first Rust object pull: %v (%v)", applied, err)
	}
	if applied, err := mergeCalDAVObject(ctx, db, "inbox", inbox, objects[0].Href, etag, body, now); err != nil || applied {
		t.Fatalf("same Rust object replay: %v (%v)", applied, err)
	}
	got, err := ReadTask(ctx, db, remote.UID)
	if err != nil || got.Title != "Rust CalDAV fixture" || got.DueText() != "2099-01-31T18:30" ||
		got.Remind == nil || *got.Remind != "2099-01-31T17:00" {
		t.Fatalf("materialized Rust VTODO: %+v (%v)", got, err)
	}
	if err := RenameTask(ctx, db, remote.UID, "Go CalDAV fixture edit", now); err != nil {
		t.Fatal(err)
	}
	updated, err := renderCalDAVTask(ctx, db, remote.UID, body, now)
	if err != nil {
		t.Fatalf("render Go store state: %v", err)
	}
	if _, err := caldav.PutObject(ctx, address, user, pass, objects[0].Href, etag, updated); err != nil {
		t.Fatalf("conditional update: %v", err)
	}
	if _, err := caldav.PutObject(ctx, address, user, pass, objects[0].Href, etag, body); !errors.Is(err, caldav.ErrConflict) {
		t.Fatalf("stale PUT did not return a version conflict: %v", err)
	}
	created, err := CreateTask(ctx, db, "inbox", "Created in Go", now)
	if err != nil {
		t.Fatal(err)
	}
	newBody, err := renderCalDAVTask(ctx, db, created, "", now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := caldav.PutObject(ctx, address, user, pass, inbox+created+".ics", "", newBody); err != nil {
		t.Fatalf("conditional create: %v", err)
	}
}

func TestRenderCalDAVTaskRefusesToDropAttachmentState(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	uid, err := CreateTask(ctx, db, "inbox", "Attachment task", now)
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.StdEncoding.EncodeToString([]byte(`{"f":{},"a":{"attachment":{}}}`))
	previous := "BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\nX-LISTS-STATE:" + encoded + "\nEND:VTODO\nEND:VCALENDAR\n"
	if body, err := renderCalDAVTask(ctx, db, uid, previous, now); err == nil || body != "" {
		t.Fatal("render discarded the remote attachment state")
	}
	if _, err := db.ExecContext(ctx, `INSERT INTO attachments(id,task_id) VALUES ('attachment',?)`, uid); err != nil {
		t.Fatal(err)
	}
	if body, err := renderCalDAVTask(ctx, db, uid, "", now); err == nil || body != "" {
		t.Fatal("render discarded the local attachment state")
	}
}

func TestCalDAVForeignFieldsCompareWithEmbeddedState(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	id, err := CreateTask(ctx, db, "inbox", "Newer local title", now)
	if err != nil {
		t.Fatal(err)
	}
	if err := SetTaskDate(ctx, db, id, "remind", "2099-01-30", now); err != nil {
		t.Fatal(err)
	}
	state := `{"f":{"title":["Previously sent","000000000001-0000-aaaaaaaaaaaa"],"due":["2099-01-31","000000000001-0001-aaaaaaaaaaaa"],"tag:drop":[true,"000000000001-0002-aaaaaaaaaaaa"]}}`
	calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + id + "\n" +
		"SUMMARY:Previously sent\nDESCRIPTION:Foreign notes\nDUE:20990201\nPRIORITY:2\nCATEGORIES:new\nX-LISTS-STATE:" +
		base64.StdEncoding.EncodeToString([]byte(state)) + "\nEND:VTODO\nEND:VCALENDAR\n")
	if err != nil {
		t.Fatal(err)
	}
	if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
		return mergeCalDAVTaskFields(ctx, tx, "inbox", caldav.ReadTask(calendar, time.UTC), now)
	}); err != nil {
		t.Fatal(err)
	}
	got, err := ReadTask(ctx, db, id)
	if err != nil || got.Title != "Newer local title" || got.Notes != "Foreign notes" || got.DueText() != "2099-02-01" ||
		got.Priority != 3 || got.Remind == nil || *got.Remind != "2099-01-30" || !slices.Equal(got.Tags, []string{"new"}) {
		t.Fatalf("foreign edit did not merge with local state: %+v (%v)", got, err)
	}
}

func TestCalDAVForeignTaskWithoutState(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	list, _, err := CreateList(ctx, db, "Work", now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := CreateTask(ctx, db, list, "Existing", now); err != nil {
		t.Fatal(err)
	}
	const uid = "foreign-task"
	merge := func(properties string) {
		t.Helper()
		calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\n" + properties + "END:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		if err := writeTransaction(ctx, db, func(tx *sql.Tx) error {
			return mergeCalDAVTaskFields(ctx, tx, list, caldav.ReadTask(calendar, time.UTC), now)
		}); err != nil {
			t.Fatal(err)
		}
	}
	merge("SUMMARY:Foreign task\nDTSTART:20990101\nDUE:20990102\nCATEGORIES:first\n")
	var appended bool
	if err := db.QueryRowContext(ctx, `SELECT t.pos>e.pos FROM tasks t JOIN tasks e ON e.eff_list=t.eff_list WHERE t.id=? AND e.title='Existing'`, uid).
		Scan(&appended); err != nil || !appended {
		t.Fatalf("foreign task was not appended to the calendar list: %v", err)
	}
	if err := SetTaskDate(ctx, db, uid, "remind", "2099-01-01", now); err != nil {
		t.Fatal(err)
	}
	merge("SUMMARY:Renamed\n")
	stamp := func() string {
		t.Helper()
		var stamp string
		if err := db.QueryRowContext(ctx, `SELECT max(stamp) FROM fields WHERE kind='task' AND id=?`, uid).Scan(&stamp); err != nil {
			t.Fatal(err)
		}
		return stamp
	}
	before := stamp()
	merge("SUMMARY:Renamed\n")
	got, err := ReadTask(ctx, db, uid)
	if err != nil || got.ListID != list || got.Title != "Renamed" || got.Start != nil || got.Due != nil ||
		len(got.Tags) != 0 || got.Remind == nil || *got.Remind != "2099-01-01" || stamp() != before {
		t.Fatalf("unexpected stateless merge or replay: %+v (%v)", got, err)
	}
}

func TestMaterializeCalDAVTaskRegisters(t *testing.T) {
	db, _, now := undoFixture(t)
	ctx := t.Context()
	const uid = "caldav-fixture"
	const original = `{"f":{"title":["Remote title","000000000001-0000-aaaaaaaaaaaa"],"due":["2099-01-31","000000000001-0001-aaaaaaaaaaaa"]}}`
	const updated = `{"f":{"title":["Stale title","000000000001-0000-aaaaaaaaaaaa"],"due":["2099-02-01","000000000002-0000-aaaaaaaaaaaa"]}}`
	apply := func(body string) (int, error) {
		t.Helper()
		calendar, err := caldav.ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:" + uid + "\nX-LISTS-STATE:" + base64.StdEncoding.EncodeToString([]byte(body)) + "\nEND:VTODO\nEND:VCALENDAR\n")
		if err != nil {
			t.Fatal(err)
		}
		remote := caldav.ReadTask(calendar, time.UTC)
		if remote == nil || remote.State == nil {
			t.Fatal("missing task state fixture")
		}
		var changed int
		err = writeTransaction(ctx, db, func(tx *sql.Tx) error {
			var err error
			changed, err = applyCalDAVTaskRegisters(ctx, tx, remote)
			return err
		})
		return changed, err
	}
	check := func(title, due string, titleDirty int) {
		t.Helper()
		got, err := ReadTask(ctx, db, uid)
		if err != nil || got.Title != title || got.DueText() != due || got.ListID != "inbox" {
			t.Fatalf("task projection: %+v (%v)", got, err)
		}
		var titleValue, dueValue string
		var titleFlag, dueFlag int
		if err := db.QueryRowContext(ctx, `SELECT json_extract(t.value,'$'),json_extract(d.value,'$'),t.dirty,d.dirty
			FROM fields t JOIN fields d USING(kind,id) WHERE t.kind='task' AND t.id=? AND t.field='title' AND d.field='due'`, uid).
			Scan(&titleValue, &dueValue, &titleFlag, &dueFlag); err != nil || titleValue != title || dueValue != due || titleFlag != titleDirty || dueFlag != 0 {
			t.Fatalf("registers: %q/%q, dirty %d/%d (%v)", titleValue, dueValue, titleFlag, dueFlag, err)
		}
	}
	if n, err := apply(original); err != nil || n != 2 {
		t.Fatalf("apply first VTODO: %d (%v)", n, err)
	}
	check("Remote title", "2099-01-31", 0)
	if err := RenameTask(ctx, db, uid, "Local title", now); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TRIGGER reject_caldav BEFORE UPDATE OF due ON tasks BEGIN SELECT RAISE(IGNORE); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := apply(updated); err == nil {
		t.Fatal("failed projection did not abort VTODO application")
	}
	check("Local title", "2099-01-31", 1)
	if _, err := db.Exec(`DROP TRIGGER reject_caldav`); err != nil {
		t.Fatal(err)
	}
	if n, err := apply(updated); err != nil || n != 1 {
		t.Fatalf("retry VTODO: %d (%v)", n, err)
	}
	if n, err := apply(updated); err != nil || n != 0 {
		t.Fatalf("replayed VTODO rewrote registers: %d (%v)", n, err)
	}
	check("Local title", "2099-02-01", 1)
	if reader := os.Getenv("LISTS_RUST_READER"); reader != "" {
		var file string
		if err := db.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&file); err != nil {
			t.Fatal(err)
		}
		out, err := exec.CommandContext(ctx, reader, filepath.Dir(file), "list").CombinedOutput()
		if err != nil || string(out) != "inbox\t2099-02-01\tLocal title\n" {
			t.Fatalf("Rust did not read the merged VTODO: %s (%v)", out, err)
		}
	}
}
